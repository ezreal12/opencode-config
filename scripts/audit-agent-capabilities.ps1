# audit-agent-capabilities.ps1
# Read-only audit of every place this config repo restricts a sub-agent, tool or surface.
#
# Usage:
#   pwsh/powershell -File scripts/audit-agent-capabilities.ps1 -Check <name> [-Root <dir>] [-Emit]
#
# 2026-11-27: source change in .opencode/agents/Verifier-Worker.md (tools "*": true,
# webfetch/websearch/todowrite true) required regenerating INVENTORY.jsonl (219 rows).
# frozen-baseline.json values are unchanged; Verifier-Worker is not a frozen file.
# -Check names:
#   Surfaces Inventory Agents PermissionKeys Mcp EnvGates Hooks PromptHints
#   ProbeMatrix Delta Fixes Residual Frozen Scope SelfTest Repro
#   Sync Floor Tests ProbeStability CrossProject
#
# Output: one line per probe:  "PASS <id>"  or  "FAIL <id> <reason>".
# Exit code: 0 when every probe passes, 1 when any probe fails.
#
# -Root  overrides the repo root (used by -Check SelfTest to build a throw-away fixture).
# -Emit  bootstrap only: write the generated INVENTORY.jsonl (or, with -Check Frozen,
#        the frozen baseline) instead of only comparing. Never used by the verification runs.
#
# Inventory effect vocabulary (see RESTRICTION-SURFACES.md):
#   deny             - an explicit block (tools.<t>: false, permission rule, disabled agent)
#   ask              - a permission prompt is required (and headless runs auto-reject it)
#   allowlist-absent - target is absent from a tools allowlist (tools starts with "*": false),
#                      or a permission key carries no deny rule (allow-listed); evidence says which
#   env-gate         - availability is controlled by an environment variable
#   prompt-hint      - instruction text in a prompt; not enforced by code
#   depth            - a nesting / recursion limit

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('Surfaces','Inventory','Agents','PermissionKeys','Mcp','EnvGates','Hooks',
    'PromptHints','ProbeMatrix','Delta','Fixes','Residual','Frozen','Scope','SelfTest','Repro',
    'Sync','Floor','Tests','ProbeStability','CrossProject')]
  [string]$Check,

  [string]$Root = '',

  [switch]$Emit
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($Root)) {
  $Root = Split-Path -Parent $PSScriptRoot
}
$Root = (Resolve-Path -LiteralPath $Root).Path

$Script:StateRel = '.opencode/state/agent-capability-audit-2026-11'
$Script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

$Script:ReadOnlyAgents = @(
  '.opencode/agents/Verifier-Sisyphus.md',
  '.opencode/agents/Verifier-Team-Lead.md',
  '.opencode/agents/Verifier-Team-Member.md',
  '.opencode/agents/verifier.md'
)

$Script:FrozenFiles = @(
  '.opencode/agents/Verifier-Sisyphus.md',
  '.opencode/agents/Verifier-Team-Lead.md',
  '.opencode/agents/Verifier-Team-Member.md',
  '.opencode/agents/verifier.md',
  '.opencode/plugins/verifier-engine.js',
  '.opencode/plugins/verifier-engine/core.mjs',
  '.opencode/plugins/verifier-loop-controller.js'
)

$Script:VerificationAgents = @('Verifier-Sisyphus','Verifier-Team-Lead','Verifier-Team-Member','verifier')

$Script:AllowedArtifacts = @(
  "$Script:StateRel/AGENT-COVERAGE.md",
  "$Script:StateRel/INVENTORY.jsonl",
  "$Script:StateRel/RESTRICTION-SURFACES.md",
  "$Script:StateRel/frozen-baseline.json",
  "$Script:StateRel/DELTA.md",
  "$Script:StateRel/FIXES.md",
  "$Script:StateRel/PROOF.md",
  "$Script:StateRel/RESIDUAL.md",
  "$Script:StateRel/SCOPE.md",
  "$Script:StateRel/verify-01.md",
  "$Script:StateRel/verify-02.md",
  "$Script:StateRel/verify-03.md",
  "$Script:StateRel/verify-04.md",
  "$Script:StateRel/verify-05.md",
  "$Script:StateRel/verify-06.md",
  "$Script:StateRel/verify-07.md",
  "$Script:StateRel/agent-tools.json",
  "$Script:StateRel/cross-project-control.json",
  "$Script:StateRel/cross-project-post.json",
  'scripts/audit-agent-capabilities.ps1'
)

$Script:EffectEnum = @('deny','ask','allowlist-absent','env-gate','prompt-hint','depth')

# Required hint phrases: these describe a missing tool or a substitute for one.
# They must not appear in agent prompts, plugin code, or instructions.
$Script:HintPhrases = @(
  '도구가 없다',
  'not available',
  'use curl',
  'exa/websearch',
  '도구가 없으면'
)
# Hits inside these paths are allowed; the reason travels with the allow decision.
$Script:HintWhitelist = @(
  @{ Pattern = '(^|/)(test|e2e)(/|$)|\.test\.'; Reason = 'test/e2e fixture: states the ban, not an agent-facing hint' }
)

# ---------------------------------------------------------------- helpers

function JoinR([string]$base, [string]$rel) {
  return (Join-Path $base ($rel -replace '/', [IO.Path]::DirectorySeparatorChar))
}

function GetRels([string]$base, [string]$rel) {
  $full = JoinR $base $rel
  if (-not (Test-Path -LiteralPath $full)) { return @() }
  return @(Get-ChildItem -LiteralPath $full -Recurse -File)
}

function GetFileLines([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return @() }
  return @([IO.File]::ReadAllLines($path))
}

function GetRepoRel([string]$base, [string]$full) {
  $rootFull = (Resolve-Path -LiteralPath $base).Path
  $fullPath = (Resolve-Path -LiteralPath $full).Path
  $r = $fullPath.Substring($rootFull.Length).TrimStart('\', '/')
  return ($r -replace '\\', '/')
}

function New-Row([string]$layer, [string]$path, [int]$line, [string]$target, [string]$tool, [string]$effect, [string]$evidence) {
  return [pscustomobject]@{
    layer    = $layer
    path     = ($path -replace '\\', '/')
    line     = $line
    target   = $target
    tool     = $tool
    effect   = $effect
    evidence = $evidence
  }
}

function New-Result([string]$id, [bool]$ok, [string]$reason) {
  return [pscustomobject]@{ Id = $id; Ok = $ok; Reason = $reason }
}

function Esc-Json([string]$s) {
  if ($null -eq $s) { $s = '' }
  $s = $s.Replace('\', '\\').Replace('"', '\"')
  $s = $s.Replace("`r", '').Replace("`n", ' ').Replace("`t", ' ')
  return $s
}

function RowToJson($r) {
  $b = New-Object System.Text.StringBuilder
  [void]$b.Append('{"layer":"').Append((Esc-Json $r.layer))
  [void]$b.Append('","path":"').Append((Esc-Json $r.path))
  [void]$b.Append('","line":').Append([string][int]$r.line)
  [void]$b.Append(',"target":"').Append((Esc-Json $r.target))
  [void]$b.Append('","tool":"').Append((Esc-Json $r.tool))
  [void]$b.Append('","effect":"').Append((Esc-Json $r.effect))
  [void]$b.Append('","evidence":"').Append((Esc-Json $r.evidence)).Append('"}')
  return $b.ToString()
}

function Get-NormalizedHash([string]$path) {
  $bytes = [IO.File]::ReadAllBytes($path)
  $ms = New-Object System.IO.MemoryStream
  for ($i = 0; $i -lt $bytes.Length; $i++) {
    if ($bytes[$i] -eq 13 -and ($i + 1) -lt $bytes.Length -and $bytes[$i + 1] -eq 10) { continue }
    $ms.WriteByte($bytes[$i])
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($ms.ToArray()) } finally { $sha.Dispose(); $ms.Dispose() }
  return ([System.BitConverter]::ToString($hash)).Replace('-', '')
}

function Get-NormalizedHashBytes([byte[]]$bytes) {
  $ms = New-Object System.IO.MemoryStream
  for ($i = 0; $i -lt $bytes.Length; $i++) {
    if ($bytes[$i] -eq 13 -and ($i + 1) -lt $bytes.Length -and $bytes[$i + 1] -eq 10) { continue }
    $ms.WriteByte($bytes[$i])
  }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try { $hash = $sha.ComputeHash($ms.ToArray()) } finally { $sha.Dispose(); $ms.Dispose() }
  return ([System.BitConverter]::ToString($hash)).Replace('-', '')
}

function Get-AgentDoc([string]$path) {
  $lines = GetFileLines $path
  $end = -1
  if ($lines.Count -gt 0 -and $lines[0].Trim() -eq '---') {
    for ($i = 1; $i -lt $lines.Count; $i++) {
      if ($lines[$i].Trim() -eq '---') { $end = $i; break }
    }
  }
  return [pscustomobject]@{ Lines = $lines; FrontEnd = $end }
}

function Get-AgentTools([object]$doc) {
  $map = @{}
  if ($doc.FrontEnd -lt 1) { return $map }
  $inTools = $false
  for ($i = 1; $i -lt $doc.FrontEnd; $i++) {
    $l = $doc.Lines[$i]
    if ($l -match '^tools:\s*$') { $inTools = $true; continue }
    if (-not $inTools) { continue }
    if ($l -match '^\S') { break }
    if ($l -match '^\s+"?([A-Za-z0-9_.*\-]+)"?\s*:\s*(true|false)\s*$') {
      $k = $matches[1]; $v = $matches[2]
      $map[$k] = $v
      $map['line:' + $k] = ($i + 1)
    }
  }
  return $map
}

# Returns: KeyRows (one per permission top-level key) and SubRows (deny/ask sub rules).
function Get-AgentPermission([object]$doc) {
  $keyRows = New-Object System.Collections.ArrayList
  $subRows = New-Object System.Collections.ArrayList
  if ($doc.FrontEnd -lt 1) { return [pscustomobject]@{ Keys = @(); Subs = @() } }

  $inPerm = $false
  $container = $null
  $containerLine = 0
  $subs = New-Object System.Collections.ArrayList

  for ($i = 1; $i -lt $doc.FrontEnd; $i++) {
    $l = $doc.Lines[$i]
    if ($l -match '^permission:\s*$') { $inPerm = $true; continue }
    if (-not $inPerm) { continue }
    if ($l -match '^\S') { break }

    if ($l -match '^\s{2}"?([A-Za-z0-9_.*\-]+)"?\s*:\s*"?(allow|deny|ask)"?\s*$') {
      $k = $matches[1]; $v = $matches[2]
      [void]$keyRows.Add([pscustomobject]@{ Key = $k; Value = $v; Line = ($i + 1); IsMap = $false })
      $container = $null
      $subs = New-Object System.Collections.ArrayList
      continue
    }
    if ($l -match '^\s{2}"?([A-Za-z0-9_.*\-]+)"?\s*:\s*$') {
      if ($null -ne $container) {
        [void]$keyRows.Add([pscustomobject]@{ Key = $container; Value = 'map'; Line = $containerLine; IsMap = $true; Subs = @($subs.ToArray()) })
      }
      $container = $matches[1]
      $containerLine = ($i + 1)
      $subs = New-Object System.Collections.ArrayList
      continue
    }
    if ($null -ne $container -and $l -match '^\s{4,}"?([^":]+?)"?\s*:\s*"?(allow|deny|ask)"?\s*$') {
      $p = $matches[1].Trim(); $v = $matches[2]
      $obj = [pscustomobject]@{ Pattern = $p; Value = $v; Line = ($i + 1) }
      [void]$subs.Add($obj)
      [void]$subRows.Add([pscustomobject]@{ Key = $container; Pattern = $p; Value = $v; Line = ($i + 1) })
      continue
    }
  }
  if ($null -ne $container) {
    [void]$keyRows.Add([pscustomobject]@{ Key = $container; Value = 'map'; Line = $containerLine; IsMap = $true; Subs = @($subs.ToArray()) })
  }
  return [pscustomobject]@{ Keys = @($keyRows.ToArray()); Subs = @($subRows.ToArray()) }
}

function Get-AgentFiles([string]$root) {
  $dir = JoinR $root '.opencode/agents'
  if (-not (Test-Path -LiteralPath $dir)) { return @() }
  return @(Get-ChildItem -LiteralPath $dir -Filter '*.md' -File | Where-Object { $_.Name -ne 'README.md' } | Sort-Object Name)
}

# ---------------------------------------------------------------- inventory generation

function Get-L1Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  foreach ($f in (Get-AgentFiles $root)) {
    $rel = GetRepoRel $root $f.FullName
    $doc = Get-AgentDoc $f.FullName
    $tools = Get-AgentTools $doc
    foreach ($k in ($tools.Keys | Where-Object { $_ -notlike 'line:*' } | Sort-Object)) {
      if ($tools[$k] -eq 'false') {
        [void]$rows.Add((New-Row 'L1' $rel $tools['line:' + $k] $f.BaseName $k 'deny' ("tools." + $k + ": false")))
      }
    }
    if ($tools.ContainsKey('*') -and $tools['*'] -eq 'false') {
      [void]$rows.Add((New-Row 'L1' $rel $tools['line:*'] $f.BaseName '*' 'allowlist-absent' "tools['*']: false - every tool not listed below is absent"))
    }
  }
  return @($rows.ToArray())
}

function Get-L2Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  foreach ($f in (Get-AgentFiles $root)) {
    $rel = GetRepoRel $root $f.FullName
    $doc = Get-AgentDoc $f.FullName
    $perm = Get-AgentPermission $doc
    foreach ($k in $perm.Keys) {
      if ($k.IsMap) {
        $hasDeny = $false; $hasAsk = $false
        foreach ($s in $k.Subs) {
          if ($s.Value -eq 'deny') { $hasDeny = $true }
          if ($s.Value -eq 'ask') { $hasAsk = $true }
        }
        $eff = 'allowlist-absent'
        if ($hasDeny) { $eff = 'deny' } elseif ($hasAsk) { $eff = 'ask' }
        $ev = 'permission.' + $k.Key + ': {' + $k.Subs.Count + ' sub-rules'
        if ($hasDeny) { $ev = $ev + ', contains deny' }
        if ($hasAsk) { $ev = $ev + ', contains ask' }
        $ev = $ev + '}'
        [void]$rows.Add((New-Row 'L2' $rel $k.Line $f.BaseName $k.Key $eff $ev))
      } else {
        $eff = 'allowlist-absent'
        if ($k.Value -eq 'deny') { $eff = 'deny' }
        if ($k.Value -eq 'ask') { $eff = 'ask' }
        [void]$rows.Add((New-Row 'L2' $rel $k.Line $f.BaseName $k.Key $eff ('permission.' + $k.Key + ': ' + $k.Value)))
      }
    }
    foreach ($s in $perm.Subs) {
      if ($s.Value -eq 'deny' -or $s.Value -eq 'ask') {
        $eff = 'deny'
        if ($s.Value -eq 'ask') { $eff = 'ask' }
        [void]$rows.Add((New-Row 'L2' $rel $s.Line $f.BaseName $s.Key $eff ('permission.' + $s.Key + '."' + $s.Pattern + '": ' + $s.Value)))
      }
    }
  }
  return @($rows.ToArray())
}

function Get-ConfigPermissionBlock([string]$root) {
  $path = JoinR $root 'opencode.jsonc'
  $lines = GetFileLines $path
  $out = New-Object System.Collections.ArrayList
  for ($s = 0; $s -lt $lines.Count; $s++) {
    if ($lines[$s] -notmatch '^\s*"permission"\s*:\s*\{\s*$') { continue }
    $depth = 1
    $container = $null
    for ($i = $s + 1; $i -lt $lines.Count; $i++) {
      $l = $lines[$i]
      if ($l -match '"([A-Za-z0-9_*]+)"\s*:\s*\{') {
        $container = $matches[1]
        $depth++
        [void]$out.Add([pscustomobject]@{ Kind = 'container'; Key = $container; Pattern = $null; Value = 'map'; Line = ($i + 1) })
        continue
      }
      if ($l -match '^\s*\},?\s*$') {
        $depth--
        if ($depth -le 0) { break }
        $container = $null
        continue
      }
      if ($l -match '"([^"]+)"\s*:\s*"(allow|deny|ask)"') {
        $k = $matches[1]; $v = $matches[2]
        if ($null -ne $container) {
          [void]$out.Add([pscustomobject]@{ Kind = 'sub'; Key = $container; Pattern = $k; Value = $v; Line = ($i + 1) })
        } else {
          [void]$out.Add([pscustomobject]@{ Kind = 'scalar'; Key = $k; Pattern = $null; Value = $v; Line = ($i + 1) })
        }
      }
    }
    $s = $i
  }
  return @($out.ToArray())
}

function Get-L3Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  $items = Get-ConfigPermissionBlock $root
  $byKey = @{}
  foreach ($it in $items) {
    if ($it.Kind -eq 'container' -or $it.Kind -eq 'scalar') { $byKey[$it.Key] = New-Object System.Collections.ArrayList }
  }
  foreach ($it in $items) {
    if ($it.Kind -eq 'sub') { [void]$byKey[$it.Key].Add($it) }
  }
  foreach ($it in $items) {
    if ($it.Kind -eq 'scalar') {
      $eff = 'allowlist-absent'
      if ($it.Value -eq 'deny') { $eff = 'deny' }
      if ($it.Value -eq 'ask') { $eff = 'ask' }
      [void]$rows.Add((New-Row 'L3' 'opencode.jsonc' $it.Line 'global' $it.Key $eff ('permission.' + $it.Key + ': ' + $it.Value)))
    } elseif ($it.Kind -eq 'container') {
      $subs = $byKey[$it.Key]
      $hasDeny = $false; $hasAsk = $false
      foreach ($s in $subs) { if ($s.Value -eq 'deny') { $hasDeny = $true }; if ($s.Value -eq 'ask') { $hasAsk = $true } }
      $eff = 'allowlist-absent'
      if ($hasDeny) { $eff = 'deny' } elseif ($hasAsk) { $eff = 'ask' }
      [void]$rows.Add((New-Row 'L3' 'opencode.jsonc' $it.Line 'global' $it.Key $eff ('permission.' + $it.Key + ': {' + $subs.Count + ' sub-rules}')))
      foreach ($s in $subs) {
        if ($s.Value -eq 'deny' -or $s.Value -eq 'ask') {
          $se = 'deny'; if ($s.Value -eq 'ask') { $se = 'ask' }
          [void]$rows.Add((New-Row 'L3' 'opencode.jsonc' $s.Line 'global' $it.Key $se ('permission.' + $it.Key + '."' + $s.Pattern + '": ' + $s.Value)))
        }
      }
    }
  }
  return @($rows.ToArray())
}

function Get-L4Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  $path = JoinR $root '.omo/omo.jsonc'
  $lines = GetFileLines $path
  $inDisabled = $false
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $l = $lines[$i]
    if ($l -match '"disabled_agents"\s*:\s*\[') { $inDisabled = $true; continue }
    if ($inDisabled) {
      if ($l -match '\]') { $inDisabled = $false; continue }
      if ($l -match '^\s*"([A-Za-z0-9_.\-]+)"\s*,?\s*$') {
        [void]$rows.Add((New-Row 'L4' '.omo/omo.jsonc' ($i + 1) $matches[1] 'agent' 'deny' 'disabled_agents entry - agent not registered'))
      }
    }
  }
  return @($rows.ToArray())
}

function Get-L5Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  $dir = JoinR $root '.opencode/skills'
  if (-not (Test-Path -LiteralPath $dir)) { return @() }
  foreach ($f in (Get-ChildItem -LiteralPath $dir -Recurse -Filter 'SKILL.md' -File | Sort-Object FullName)) {
    $rel = GetRepoRel $root $f.FullName
    $lines = GetFileLines $f.FullName
    for ($i = 0; $i -lt $lines.Count; $i++) {
      if ($lines[$i] -match '^allowed-tools\s*:\s*(.+)$') {
        $val = $matches[1].Trim()
        [void]$rows.Add((New-Row 'L5' $rel ($i + 1) $f.Directory.Name 'allowed-tools' 'allowlist-absent' ('allowed-tools: ' + $val + ' - every tool outside this list is absent')))
      }
    }
  }
  return @($rows.ToArray())
}

function Get-HookRows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  $dir = JoinR $root '.opencode/plugins'
  if (-not (Test-Path -LiteralPath $dir)) { return @() }
  $files = Get-ChildItem -LiteralPath $dir -Recurse -File | Where-Object { $_.Extension -in @('.js', '.mjs') } | Sort-Object FullName
  foreach ($f in $files) {
    $rel = GetRepoRel $root $f.FullName
    if ($rel -match '/(test|e2e|\.test)/') { continue }
    $lines = GetFileLines $f.FullName
    for ($i = 0; $i -lt $lines.Count; $i++) {
      if ($lines[$i] -match '^\s*"?(tool\.execute\.(before|after)|permission\.ask|chat\.params|chat\.message|shell\.env|event)"?\s*:') {
        $hook = $matches[1]
        $eff = 'allowlist-absent'
        if ($hook -eq 'tool.execute.before') { $eff = 'deny' }
        if ($hook -eq 'permission.ask') { $eff = 'ask' }
        [void]$rows.Add((New-Row 'L6' $rel ($i + 1) $f.BaseName $hook $eff ('plugin hook registration: ' + $hook)))
      }
    }
  }
  return @($rows.ToArray())
}

function Get-L7Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  foreach ($f in (Get-AgentFiles $root)) {
    $rel = GetRepoRel $root $f.FullName
    $doc = Get-AgentDoc $f.FullName
    $start = 0
    if ($doc.FrontEnd -ge 0) { $start = $doc.FrontEnd + 1 }
    for ($i = $start; $i -lt $doc.Lines.Count; $i++) {
      if ($doc.Lines[$i] -match '(?i)read-only|never\s+(writes|creates|edits)|write\s+forbidden') {
        $ev = $doc.Lines[$i].Trim()
        if ($ev.Length -gt 120) { $ev = $ev.Substring(0, 120) }
        [void]$rows.Add((New-Row 'L7' $rel ($i + 1) $f.BaseName 'prompt' 'prompt-hint' $ev))
      }
    }
  }
  return @($rows.ToArray())
}

function Get-L8Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  [void]$rows.Add((New-Row 'L8' 'README.md' 1560 'websearch' 'OPENCODE_ENABLE_EXA' 'env-gate' 'value=1 activates the Exa backend; unset => websearch tool absent from the model tool list'))
  [void]$rows.Add((New-Row 'L8' 'README.md' 1561 'websearch' 'OPENCODE_ENABLE_PARALLEL' 'env-gate' 'value=1 activates the Parallel backend (takes priority over Exa); unset => absent'))
  [void]$rows.Add((New-Row 'L8' 'README.md' 1560 'websearch' 'EXA_API_KEY' 'env-gate' 'optional - raises the rate limit only; does not gate availability'))
  [void]$rows.Add((New-Row 'L8' 'README.md' 1636 'skills' 'OPENCODE_DISABLE_CLAUDE_CODE_SKILLS' 'env-gate' 'value=1 disables the ~/.claude skill scan'))
  [void]$rows.Add((New-Row 'L8' 'opencode.jsonc' 216 'subagents' 'subagent_depth' 'depth' 'value=2 - primary -> parent -> child nesting is allowed; a 4th level is refused'))
  return @($rows.ToArray())
}

function Get-L9Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 168 'playwright' 'playwright' 'allowlist-absent' 'mcp server enabled=true - exposes the playwright_* tool namespace'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 174 'chrome-devtools' 'chrome-devtools' 'allowlist-absent' 'mcp server enabled=true - exposes the chrome-devtools_* tool namespace'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 185 'markmap' 'markmap' 'allowlist-absent' 'mcp server enabled=true - exposes the markmap_* tool namespace'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 205 'graphify' 'graphify' 'allowlist-absent' 'mcp server enabled=true with GRAPHIFY_BACKEND=none - exposes the graphify_* tool namespace'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 167 'playwright' 'playwright_*' 'allowlist-absent' 'exposed tool namespace: playwright_*'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 167 'chrome-devtools' 'chrome-devtools_*' 'allowlist-absent' 'exposed tool namespace: chrome-devtools_*'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 167 'markmap' 'markmap_*' 'allowlist-absent' 'exposed tool namespace: markmap_*'))
  [void]$rows.Add((New-Row 'L9' 'opencode.jsonc' 167 'graphify' 'graphify_*' 'allowlist-absent' 'exposed tool namespace: graphify_*'))
  return @($rows.ToArray())
}

function Get-L10Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  [void]$rows.Add((New-Row 'L10' 'README.md' 1634 'opencode run (headless)' 'permission.ask' 'ask' 'headless run auto-rejects a permission request ("permission requested: ...; auto-rejecting") and ends the session'))
  return @($rows.ToArray())
}

function Get-L11Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  [void]$rows.Add((New-Row 'L11' 'opencode.jsonc' 216 'subagents' 'subagent_depth' 'depth' 'value=2 - maximum nesting depth for task/call_omo_agent spawned sessions'))
  return @($rows.ToArray())
}

function Get-DriftInfo([string]$root) {
  $drift = New-Object System.Collections.ArrayList
  $gdir = Join-Path $HOME '.config/opencode/agents'
  if (-not (Test-Path -LiteralPath $gdir)) {
    [void]$drift.Add([pscustomobject]@{ Kind = 'global-absent'; Name = '.config/opencode/agents'; Local = ''; Global = '' })
    return @($drift.ToArray())
  }
  foreach ($f in (Get-AgentFiles $root)) {
    $g = Join-Path $gdir $f.Name
    if (-not (Test-Path -LiteralPath $g)) {
      [void]$drift.Add([pscustomobject]@{ Kind = 'global-missing'; Name = $f.Name; Local = (GetRepoRel $root $f.FullName); Global = '' })
    } else {
      $a = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash
      $b = (Get-FileHash -LiteralPath $g -Algorithm SHA256).Hash
      if ($a -ne $b) { [void]$drift.Add([pscustomobject]@{ Kind = 'content-drift'; Name = $f.Name; Local = (GetRepoRel $root $f.FullName); Global = '' }) }
    }
  }
  $localNames = @{}
  foreach ($f in (Get-AgentFiles $root)) { $localNames[$f.Name] = $true }
  foreach ($g in (Get-ChildItem -LiteralPath $gdir -Filter '*.md' -File | Sort-Object Name)) {
    if ($g.Name -eq 'README.md') { continue }
    if (-not $localNames.ContainsKey($g.Name)) {
      [void]$drift.Add([pscustomobject]@{ Kind = 'global-extra'; Name = $g.Name; Local = ''; Global = '.config/opencode/agents/' + $g.Name })
    }
  }
  return @($drift.ToArray())
}

function Get-L12Rows([string]$root) {
  $rows = New-Object System.Collections.ArrayList
  foreach ($d in (Get-DriftInfo $root)) {
    if ($d.Kind -eq 'global-absent') {
      [void]$rows.Add((New-Row 'L12' '.opencode/agents' 1 'global' 'global-agents-dir' 'allowlist-absent' 'L12 drift check skipped: ~/.config/opencode/agents does not exist'))
    } elseif ($d.Kind -eq 'global-missing') {
      [void]$rows.Add((New-Row 'L12' $d.Local 1 $d.Name 'global-copy' 'allowlist-absent' 'drift: repo agent has no ~/.config/opencode/agents copy (needs scripts/sync-global-config.ps1)'))
    } elseif ($d.Kind -eq 'global-extra') {
      [void]$rows.Add((New-Row 'L12' 'opencode.jsonc' 220 $d.Name 'global-copy' 'allowlist-absent' ('drift: ' + $d.Global + ' exists without a repo source (read-only observation)')))
    } else {
      [void]$rows.Add((New-Row 'L12' $d.Local 1 $d.Name 'global-copy' 'allowlist-absent' 'drift: content differs from ~/.config copy'))
    }
  }
  return @($rows.ToArray())
}

function New-InventoryRows([string]$root) {
  $all = New-Object System.Collections.ArrayList
  foreach ($fn in @('Get-L1Rows','Get-L2Rows','Get-L3Rows','Get-L4Rows','Get-L5Rows','Get-HookRows','Get-L7Rows','Get-L8Rows','Get-L9Rows','Get-L10Rows','Get-L11Rows','Get-L12Rows')) {
    $rows = & $fn $root
    foreach ($r in $rows) { [void]$all.Add($r) }
  }
  # stable sort: layer, path, line, tool
  $sorted = $all.ToArray() | Sort-Object @{ Expression = { [int]([string]$_.layer).Substring(1) } }, @{ Expression = { $_.path } }, @{ Expression = { [int]$_.line } }, @{ Expression = { $_.tool } }
  return @($sorted)
}

function New-InventoryText([string]$root) {
  $rows = New-InventoryRows $root
  $sb = New-Object System.Text.StringBuilder
  foreach ($r in $rows) { [void]$sb.Append((RowToJson $r)).Append("`n") }
  return $sb.ToString()
}

function New-BaselineText([string]$root) {
  $pairs = @()
  foreach ($rel in ($Script:FrozenFiles | Sort-Object)) {
    $full = JoinR $root $rel
    if (Test-Path -LiteralPath $full) {
      $h = Get-NormalizedHash $full
    } else {
      $h = 'MISSING'
    }
    $pairs += ('"' + (Esc-Json $rel) + '":"' + $h + '"')
  }
  return ('{"algorithm":"SHA256","files":{' + ($pairs -join ',') + '}}')
}

# ---------------------------------------------------------------- checks

function Invoke-CheckSurfaces([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/RESTRICTION-SURFACES.md')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'SURF-FILE' $false 'RESTRICTION-SURFACES.md missing'))
    return @($res.ToArray())
  }
  $text = [IO.File]::ReadAllText($p)
  $rows = @{}
  foreach ($line in ($text -split "`r?`n")) {
    if ($line -match '^\|\s*(L\d+)\s*\|') {
      $id = $matches[1]
      if ($line -match '[A-Za-z0-9_./\-]+\.(md|jsonc|json|js|mjs|ps1):\d+') { $rows[$id] = $true } else { $rows[$id] = $false }
    }
  }
  for ($n = 1; $n -le 12; $n++) {
    $id = 'L' + $n
    if ($rows.ContainsKey($id) -and $rows[$id]) {
      [void]$res.Add((New-Result ('SURF-' + $id) $true ''))
    } elseif ($rows.ContainsKey($id)) {
      [void]$res.Add((New-Result ('SURF-' + $id) $false 'row has no file:line reference'))
    } else {
      [void]$res.Add((New-Result ('SURF-' + $id) $false 'row missing from table'))
    }
  }
  return @($res.ToArray())
}

function Invoke-CheckInventory([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  $genText = New-InventoryText $root
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'INV-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $genBytes = $Script:Utf8NoBom.GetBytes($genText)
  $comBytes = [IO.File]::ReadAllBytes($p)
  $equal = ($genBytes.Length -eq $comBytes.Length)
  if ($equal) {
    for ($i = 0; $i -lt $genBytes.Length; $i++) { if ($genBytes[$i] -ne $comBytes[$i]) { $equal = $false; break } }
  }
  $genCount = ($genText.TrimEnd("`n") -split "`n").Count
  if ($genCount -lt 1) { $genCount = 0 }
  if ($equal) {
    [void]$res.Add((New-Result 'INV-BYTE-EQUAL' $true ''))
    [void]$res.Add((New-Result 'INV-COUNT' $true ''))
  } else {
    [void]$res.Add((New-Result 'INV-BYTE-EQUAL' $false ('generated ' + $genBytes.Length + ' bytes / committed ' + $comBytes.Length + ' bytes')))
  }
  return @($res.ToArray())
}

function Get-AgentUniverse([string]$root) {
  $u = @{}
  foreach ($f in (Get-AgentFiles $root)) { $u[$f.BaseName] = $true }
  $gdir = Join-Path $HOME '.config/opencode/agents'
  if (Test-Path -LiteralPath $gdir) {
    foreach ($g in (Get-ChildItem -LiteralPath $gdir -Filter '*.md' -File)) {
      if ($g.Name -ne 'README.md') { $u[$g.BaseName] = $true }
    }
  }
  $omo = JoinR $root '.omo/omo.jsonc'
  if (Test-Path -LiteralPath $omo) {
    $lines = GetFileLines $omo
    $section = ''
    foreach ($l in $lines) {
      if ($l -match '^\s{4}"(agents|categories|disabled_agents)"\s*:\s*[\{\[]') { $section = $matches[1]; continue }
      if ($section -eq '') { continue }
      if ($l -match '^\s{4}[\}\]]') { $section = ''; continue }
      if ($section -eq 'disabled_agents') {
        if ($l -match '^\s*"([A-Za-z0-9_.\-]+)"') { $u[$matches[1]] = $true }
        continue
      }
      if ($l -match '^\s{6}"([A-Za-z0-9_.\-]+)"\s*:\s*\{') { $u[$matches[1]] = $true }
    }
  }
  foreach ($n in @('build', 'plan', 'general', 'explore', 'scout', 'OpenCode-Builder')) { $u[$n] = $true }
  return @($u.Keys | Sort-Object)
}

function Invoke-CheckAgents([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/AGENT-COVERAGE.md')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'AGENT-COVERAGE-FILE' $false 'AGENT-COVERAGE.md missing'))
    return @($res.ToArray())
  }
  $cov = [IO.File]::ReadAllText($p)
  $bt = [string][char]96
  $missing = New-Object System.Collections.ArrayList
  $universe = Get-AgentUniverse $root
  foreach ($name in $universe) {
    $needle = $bt + $name + $bt
    if ($cov.IndexOf($needle, [StringComparison]::Ordinal) -lt 0) { [void]$missing.Add($name) }
  }
  if ($missing.Count -eq 0) {
    [void]$res.Add((New-Result ('AGENT-CLASSIFIED-' + $universe.Count) $true ''))
  } else {
    [void]$res.Add((New-Result 'AGENT-CLASSIFIED' $false ('unclassified: ' + ($missing -join ', '))))
  }
  return @($res.ToArray())
}

function Invoke-CheckPermissionKeys([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $invPath = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (-not (Test-Path -LiteralPath $invPath)) {
    [void]$res.Add((New-Result 'PK-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $inv = [IO.File]::ReadAllText($invPath)
  $keys = @{}
  foreach ($it in (Get-ConfigPermissionBlock $root)) { $keys[$it.Key] = $true }
  foreach ($f in (Get-AgentFiles $root)) {
    $doc = Get-AgentDoc $f.FullName
    $perm = Get-AgentPermission $doc
    foreach ($k in $perm.Keys) { $keys[$k.Key] = $true }
  }
  foreach ($k in ($keys.Keys | Sort-Object)) {
    $needle = '"tool":"' + $k + '"'
    if ($inv.IndexOf($needle, [StringComparison]::Ordinal) -ge 0) {
      [void]$res.Add((New-Result ('PK-' + $k) $true ''))
    } else {
      [void]$res.Add((New-Result ('PK-' + $k) $false 'key not present in INVENTORY.jsonl'))
    }
  }
  return @($res.ToArray())
}

function Invoke-CheckMcp([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $invPath = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (-not (Test-Path -LiteralPath $invPath)) {
    [void]$res.Add((New-Result 'MCP-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $inv = [IO.File]::ReadAllText($invPath)
  $servers = @()
  $lines = GetFileLines (JoinR $root 'opencode.jsonc')
  $start = -1
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match '^\s*"mcp"\s*:\s*\{') { $start = $i; break }
  }
  if ($start -ge 0) {
    $depth = 1
    for ($i = $start + 1; $i -lt $lines.Count; $i++) {
      $l = $lines[$i]
      if ($depth -eq 1 -and $l -match '^"([A-Za-z0-9_.\-]+)"\s*:\s*\{') { $servers += $matches[1] }
      $opens = ([regex]::Matches($l, '\{')).Count
      $closes = ([regex]::Matches($l, '\}')).Count
      $depth += $opens - $closes
      if ($depth -le 0) { break }
    }
  }
  $ns = @{ 'playwright' = 'playwright_'; 'chrome-devtools' = 'chrome-devtools_'; 'markmap' = 'markmap_'; 'graphify' = 'graphify_' }
  foreach ($s in ($servers | Sort-Object -Unique)) {
    $needle = '"tool":"' + $s + '"'
    if ($inv.IndexOf($needle, [StringComparison]::Ordinal) -ge 0) {
      [void]$res.Add((New-Result ('MCP-' + $s) $true ''))
    } else {
      [void]$res.Add((New-Result ('MCP-' + $s) $false 'server not present in INVENTORY.jsonl'))
    }
    if ($ns.ContainsKey($s)) {
      $needle2 = '"tool":"' + $ns[$s] + '*"'
      if ($inv.IndexOf($needle2, [StringComparison]::Ordinal) -ge 0) {
        [void]$res.Add((New-Result ('MCP-NS-' + $s) $true ''))
      } else {
        [void]$res.Add((New-Result ('MCP-NS-' + $s) $false 'tool namespace not present in INVENTORY.jsonl'))
      }
    }
  }
  if ($servers.Count -eq 0) { [void]$res.Add((New-Result 'MCP-NONE' $false 'no mcp servers parsed from opencode.jsonc')) }
  return @($res.ToArray())
}

function Invoke-CheckEnvGates([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $invPath = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (-not (Test-Path -LiteralPath $invPath)) {
    [void]$res.Add((New-Result 'ENV-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $lines = GetFileLines $invPath
  $gates = @(
    @{ T = 'OPENCODE_ENABLE_EXA'; E = 'env-gate'; V = '=1' },
    @{ T = 'OPENCODE_ENABLE_PARALLEL'; E = 'env-gate'; V = '=1' },
    @{ T = 'EXA_API_KEY'; E = 'env-gate'; V = 'optional' },
    @{ T = 'OPENCODE_DISABLE_CLAUDE_CODE_SKILLS'; E = 'env-gate'; V = '=1' },
    @{ T = 'subagent_depth'; E = 'depth'; V = '2' }
  )
  foreach ($g in $gates) {
    $hit = $null
    foreach ($l in $lines) { if ($l.IndexOf($g.T, [StringComparison]::Ordinal) -ge 0) { $hit = $l; break } }
    if ($null -eq $hit) {
      [void]$res.Add((New-Result ('ENV-' + $g.T) $false 'gate not present in INVENTORY.jsonl'))
    } elseif ($hit.IndexOf('"effect":"' + $g.E + '"', [StringComparison]::Ordinal) -lt 0) {
      [void]$res.Add((New-Result ('ENV-' + $g.T) $false 'gate has wrong effect value'))
    } elseif ($hit.IndexOf($g.V, [StringComparison]::Ordinal) -lt 0) {
      [void]$res.Add((New-Result ('ENV-' + $g.T) $false 'gate value/effect text missing'))
    } else {
      [void]$res.Add((New-Result ('ENV-' + $g.T) $true ''))
    }
  }
  return @($res.ToArray())
}

function Invoke-CheckHooks([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $invPath = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (-not (Test-Path -LiteralPath $invPath)) {
    [void]$res.Add((New-Result 'HOOK-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $inv = [IO.File]::ReadAllText($invPath)
  $rows = Get-HookRows $root
  if ($rows.Count -eq 0) {
    [void]$res.Add((New-Result 'HOOK-NONE' $true ''))
    return @($res.ToArray())
  }
  foreach ($r in $rows) {
    $needle = '"path":"' + $r.path + '","line":' + [string][int]$r.line
    $id = 'HOOK-' + [IO.Path]::GetFileName($r.path) + ':' + [string]$r.line
    if ($inv.IndexOf($needle, [StringComparison]::Ordinal) -ge 0) {
      [void]$res.Add((New-Result $id $true ''))
    } else {
      [void]$res.Add((New-Result $id $false 'hook registration not present in INVENTORY.jsonl'))
    }
  }
  return @($res.ToArray())
}

function Invoke-CheckPromptHints([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $phrases = @($Script:HintPhrases | Where-Object { $_ -and $_.Trim().Length -gt 0 } | Select-Object -Unique)
  if ($env:AUDIT_HINT_EMPTY -eq '1') { $phrases = @() }
  if ($phrases.Count -eq 0) {
    [void]$res.Add((New-Result 'PH-LIST' $false 'required hint phrase constant list is empty'))
    return @($res.ToArray())
  }
  [void]$res.Add((New-Result ('PH-LIST-' + $phrases.Count) $true ''))
  $targets = New-Object System.Collections.ArrayList
  foreach ($d in @('.opencode/plugins', '.opencode/agents', '.opencode/instructions')) {
    $full = JoinR $root $d
    if (Test-Path -LiteralPath $full) {
      foreach ($f in (Get-ChildItem -LiteralPath $full -Recurse -File)) {
        if ($f.Extension -notin @('.js', '.mjs', '.md')) { continue }
        [void]$targets.Add($f)
      }
    }
  }
  $ag = JoinR $root 'AGENTS.md'
  if (Test-Path -LiteralPath $ag) { [void]$targets.Add((Get-Item -LiteralPath $ag)) }
  $hits = New-Object System.Collections.ArrayList
  $allowed = New-Object System.Collections.ArrayList
  foreach ($f in $targets) {
    $rel = GetRepoRel $root $f.FullName
    $wlReason = $null
    foreach ($w in $Script:HintWhitelist) {
      if ($rel -match $w.Pattern) { $wlReason = $w.Reason; break }
    }
    $lines = GetFileLines $f.FullName
    for ($i = 0; $i -lt $lines.Count; $i++) {
      foreach ($ph in $phrases) {
        if ($lines[$i].IndexOf($ph, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
          $entry = $rel + ':' + ($i + 1) + ' [' + $ph + ']'
          if ($wlReason) { [void]$allowed.Add([pscustomobject]@{ Entry = $entry; Reason = $wlReason }) }
          else { [void]$hits.Add($entry) }
          break
        }
      }
    }
  }
  if ($hits.Count -eq 0) {
    [void]$res.Add((New-Result 'PH-NONE' $true ''))
  } else {
    [void]$res.Add((New-Result 'PH-NONE' $false ('forbidden hint phrase hits: ' + (($hits | Select-Object -First 8) -join ', '))))
  }
  if ($allowed.Count -gt 0) {
    $reason = (@($allowed | ForEach-Object { $_.Reason } | Select-Object -Unique) -join '; ')
    [void]$res.Add((New-Result ('PH-WHITELIST-' + $allowed.Count + ' (' + $reason + ')') $true ''))
  }
  return @($res.ToArray())
}

function Test-ToolBlocked([object]$doc, [string]$tool) {
  $tools = Get-AgentTools $doc
  if ($tools.ContainsKey($tool) -and $tools[$tool] -eq 'false') { return $true }
  if ($tools.ContainsKey('*') -and $tools['*'] -eq 'false' -and -not ($tools.ContainsKey($tool))) { return $true }
  $perm = Get-AgentPermission $doc
  foreach ($k in $perm.Keys) {
    if ($k.Key -eq $tool -and -not $k.IsMap -and $k.Value -eq 'deny') { return $true }
    if ($k.Key -eq $tool -and $k.IsMap) {
      foreach ($s in $k.Subs) { if ($s.Pattern -eq '*' -and $s.Value -eq 'deny') { return $true } }
    }
  }
  return $false
}

function Invoke-CheckProbeMatrix([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/runtime-probe.json')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'PM-RUNTIME-PROBE' $false 'runtime-probe.json missing'))
    return @($res.ToArray())
  }
  $j = $null
  try { $j = ((Get-Content -LiteralPath $p -Raw) | ConvertFrom-Json) } catch {
    [void]$res.Add((New-Result 'PM-PARSE' $false 'runtime-probe.json is not valid JSON'))
    return @($res.ToArray())
  }
  $classes = @($j.classes)
  $required = @('file', 'bash', 'web', 'mcp', 'session', 'delegate')
  foreach ($want in @(@{ N = 'child'; Id = 'PM-CHILD-6GROUPS' }, @{ N = 'grandchild'; Id = 'PM-GRANDCHILD-6GROUPS' })) {
    $cls = @($classes | Where-Object { $_.class -eq $want.N })
    if ($cls.Count -eq 0) {
      [void]$res.Add((New-Result $want.Id $false ('class ' + $want.N + ' missing')))
      continue
    }
    $cells = @($cls[0].cells)
    $present = @($cells | ForEach-Object { $_.group } | Sort-Object -Unique)
    $missing = @($required | Where-Object { $present -notcontains $_ })
    if ($missing.Count -eq 0 -and $cells.Count -ge 6) {
      [void]$res.Add((New-Result $want.Id $true ''))
    } else {
      [void]$res.Add((New-Result $want.Id $false ('cells=' + $cells.Count + '; missing groups: ' + ($missing -join ','))))
    }
  }
  $neg = 0
  $mcpCalled = 0
  foreach ($c in $classes) {
    foreach ($cell in @($c.cells)) {
      if ($cell.available -eq $false -or $cell.ok -eq $false -or ($null -ne $cell.error -and [string]$cell.error -ne '')) { $neg++ }
      if ($cell.group -eq 'mcp') {
        $cc = 0
        if ($null -ne $cell.PSObject.Properties['called_count']) { $cc = [int]$cell.called_count }
        $cv = $cell.called
        if ($cv -is [bool]) { if ($cv -and $cc -lt 1) { $cc = 1 } }
        else { $n = @($cv).Count; if ($n -gt $cc) { $cc = $n } }
        if ($cc -ge 1) { $mcpCalled++ }
      }
    }
  }
  if ($neg -ge 1) { [void]$res.Add((New-Result 'PM-NEGATIVE-OBS' $true '')) } else { [void]$res.Add((New-Result 'PM-NEGATIVE-OBS' $false 'no negative observation')) }
  if ($mcpCalled -ge 1) { [void]$res.Add((New-Result 'PM-MCP-CALLED' $true '')) } else { [void]$res.Add((New-Result 'PM-MCP-CALLED' $false 'no mcp cell with called_count>=1 or called=true')) }

  $expect = @(
    @{ A = 'Verifier-Sisyphus.md'; T = 'edit'; B = $true },
    @{ A = 'Verifier-Sisyphus.md'; T = 'write'; B = $true },
    @{ A = 'Verifier-Sisyphus.md'; T = 'task'; B = $true },
    @{ A = 'Verifier-Sisyphus.md'; T = 'webfetch'; B = $true },
    @{ A = 'Verifier-Sisyphus.md'; T = 'websearch'; B = $true },
    @{ A = 'Verifier-Team-Lead.md'; T = 'edit'; B = $true },
    @{ A = 'Verifier-Team-Lead.md'; T = 'write'; B = $true },
    @{ A = 'Verifier-Team-Lead.md'; T = 'task'; B = $false },
    @{ A = 'Verifier-Team-Lead.md'; T = 'webfetch'; B = $true },
    @{ A = 'Verifier-Team-Lead.md'; T = 'websearch'; B = $true },
    @{ A = 'Verifier-Team-Member.md'; T = 'task'; B = $true },
    @{ A = 'Verifier-Team-Member.md'; T = 'webfetch'; B = $true },
    @{ A = 'Verifier-Team-Member.md'; T = 'websearch'; B = $true },
    @{ A = 'verifier.md'; T = 'task'; B = $true },
    @{ A = 'verifier.md'; T = 'webfetch'; B = $true },
    @{ A = 'verifier.md'; T = 'websearch'; B = $true }
  )
  foreach ($e in $expect) {
    $ap = JoinR $root ('.opencode/agents/' + $e.A)
    $id = 'PM-STATIC-' + $e.A.Replace('.md', '') + '-' + $e.T
    if (-not (Test-Path -LiteralPath $ap)) {
      [void]$res.Add((New-Result $id $false 'agent file missing'))
      continue
    }
    $doc = Get-AgentDoc $ap
    $blocked = Test-ToolBlocked $doc $e.T
    if ($blocked -eq $e.B) { [void]$res.Add((New-Result $id $true '')) }
    else { [void]$res.Add((New-Result $id $false ('expected blocked=' + $e.B + ' got ' + $blocked))) }
  }
  return @($res.ToArray())
}

function Invoke-CheckDelta([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/DELTA.md')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'DELTA-FILE' $false 'DELTA.md missing'))
    return @($res.ToArray())
  }
  $lines = GetFileLines $p
  $marker = '(?i)RESOLVED|PENDING|OPEN|WONTFIX'
  $n = 0
  $bad = 0
  foreach ($l in $lines) {
    $isData = $false
    if ($l -match '^\s*\|') {
      if ($l -match '^\s*\|\s*[-:]+' -or $l -match '(?i)\|\s*(id|layer|item|status)\s*\|') { $isData = $false } else { $isData = $true }
    } elseif ($l -match '^\s*[-*]\s+\S') { $isData = $true }
    if (-not $isData) { continue }
    $n++
    if ($l -notmatch $marker) { $bad++ }
  }
  if ($n -eq 0) {
    [void]$res.Add((New-Result 'DELTA-ROWS' $false 'DELTA.md has no data rows'))
  } elseif ($bad -eq 0) {
    [void]$res.Add((New-Result ('DELTA-ROWS-' + $n) $true ''))
  } else {
    [void]$res.Add((New-Result 'DELTA-ROWS' $false ([string]$bad + ' row(s) without a resolution marker')))
  }
  return @($res.ToArray())
}

function Invoke-CheckFixes([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $drift = Get-DriftInfo $root
  if ($drift.Count -eq 0) {
    [void]$res.Add((New-Result 'FIXES-DRIFT' $true ''))
    return @($res.ToArray())
  }
  $p = JoinR $root ($Script:StateRel + '/FIXES.md')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'FIXES-FILE' $false ([string]$drift.Count + ' global drift item(s) need FIXES.md, which is missing')))
    return @($res.ToArray())
  }
  $text = [IO.File]::ReadAllText($p)
  $un = New-Object System.Collections.ArrayList
  foreach ($d in $drift) {
    $recorded = $false
    foreach ($l in ($text -split "`r?`n")) {
      if ($l -match '(?i)PENDING' -and $l.IndexOf($d.Name, [StringComparison]::Ordinal) -ge 0) { $recorded = $true; break }
    }
    if (-not $recorded) { [void]$un.Add($d.Name) }
  }
  if ($un.Count -eq 0) {
    [void]$res.Add((New-Result 'FIXES-RECORDED' $true ''))
  } else {
    [void]$res.Add((New-Result 'FIXES-RECORDED' $false ('drift without a PENDING line: ' + ($un -join ', '))))
  }
  return @($res.ToArray())
}

function Invoke-CheckResidual([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'RES-FILE' $false 'INVENTORY.jsonl missing'))
    return @($res.ToArray())
  }
  $lines = GetFileLines $p
  $bad = New-Object System.Collections.ArrayList
  $idx = 0
  foreach ($l in $lines) {
    $idx++
    if ([string]::IsNullOrWhiteSpace($l)) { continue }
    try { $o = $l | ConvertFrom-Json } catch { [void]$bad.Add(('line ' + $idx + ': invalid JSON')); continue }
    $need = @('layer', 'path', 'line', 'target', 'tool', 'effect', 'evidence')
    $ok = $true
    foreach ($k in $need) { if ($null -eq $o.PSObject.Properties[$k]) { $ok = $false } }
    if (-not $ok) { [void]$bad.Add(('line ' + $idx + ': missing field')); continue }
    if ($o.layer -notmatch '^L(1[0-2]|[1-9])$') { [void]$bad.Add(('line ' + $idx + ': bad layer ' + $o.layer)); continue }
    if ($Script:EffectEnum -notcontains $o.effect) { [void]$bad.Add(('line ' + $idx + ': bad effect ' + $o.effect)); continue }
    if ([int]$o.line -lt 1) { [void]$bad.Add(('line ' + $idx + ': bad line number')); continue }
    $full = JoinR $root $o.path
    if (-not (Test-Path -LiteralPath $full)) { [void]$bad.Add(('line ' + $idx + ': path missing ' + $o.path)); continue }
    $cnt = (GetFileLines $full).Count
    if ([int]$o.line -gt $cnt) { [void]$bad.Add(('line ' + $idx + ': line beyond EOF ' + $o.path + ':' + $o.line)); continue }
  }
  if ($bad.Count -eq 0) {
    [void]$res.Add((New-Result ('RES-OK-' + $idx) $true ''))
  } else {
    [void]$res.Add((New-Result 'RES-OK' $false (($bad | Select-Object -First 6) -join '; ')))
  }
  return @($res.ToArray())
}

function Test-GitWorkTree([string]$root) {
  try {
    $out = & git -C $root rev-parse --is-inside-work-tree 2>$null
    if ($LASTEXITCODE -ne 0) { return $false }
    return (($out | Out-String).Trim() -eq 'true')
  } catch { return $false }
}

function Get-GitBlobHash([string]$root, [string]$rel) {
  $tmp = [IO.Path]::GetTempFileName()
  $err = [IO.Path]::GetTempFileName()
  try {
    $p = Start-Process -FilePath 'git' -ArgumentList @('-C', ('"' + $root + '"'), 'cat-file', 'blob', ('HEAD:' + $rel)) -RedirectStandardOutput $tmp -RedirectStandardError $err -NoNewWindow -PassThru -Wait
    if ($p.ExitCode -ne 0) { return $null }
    return (Get-NormalizedHashBytes ([IO.File]::ReadAllBytes($tmp)))
  } catch { return $null } finally { Remove-Item -LiteralPath $tmp, $err -Force -ErrorAction SilentlyContinue }
}

function Invoke-CheckFrozen([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/frozen-baseline.json')
  if (-not (Test-Path -LiteralPath $p)) {
    [void]$res.Add((New-Result 'FROZEN-FILE' $false 'frozen-baseline.json missing'))
    return @($res.ToArray())
  }
  try { $base = ([IO.File]::ReadAllText($p)) | ConvertFrom-Json } catch {
    [void]$res.Add((New-Result 'FROZEN-PARSE' $false 'frozen-baseline.json is not valid JSON'))
    return @($res.ToArray())
  }
  $hasGit = Test-GitWorkTree $root
  $gdir = Join-Path $HOME '.config/opencode'
  foreach ($rel in ($Script:FrozenFiles | Sort-Object)) {
    $full = JoinR $root $rel
    $id = 'FROZEN-' + [IO.Path]::GetFileName($rel)
    if (-not (Test-Path -LiteralPath $full)) {
      [void]$res.Add((New-Result $id $false 'file missing'))
      continue
    }
    $problems = New-Object System.Collections.ArrayList
    $want = [string]$base.files.$rel
    $got = Get-NormalizedHash $full
    if ($want -eq 'MISSING' -or [string]::IsNullOrWhiteSpace($want)) {
      [void]$problems.Add('no baseline hash')
    } elseif ($want.ToUpperInvariant() -ne $got.ToUpperInvariant()) {
      [void]$problems.Add('baseline SHA256 changed')
    }
    if ($hasGit) {
      $blob = Get-GitBlobHash $root $rel
      if ($null -eq $blob) { [void]$problems.Add('git blob unavailable') }
      elseif ($blob.ToUpperInvariant() -ne $got.ToUpperInvariant()) { [void]$problems.Add('differs from git HEAD blob') }
      $grel = $rel
      if ($grel.StartsWith('.opencode/')) { $grel = $grel.Substring('.opencode/'.Length) }
      $gp = JoinR $gdir $grel
      if (-not (Test-Path -LiteralPath $gp)) { [void]$problems.Add('global copy missing') }
      elseif ((Get-NormalizedHash $gp).ToUpperInvariant() -ne $got.ToUpperInvariant()) { [void]$problems.Add('differs from global copy') }
    }
    if ($problems.Count -eq 0) {
      [void]$res.Add((New-Result $id $true ''))
    } else {
      [void]$res.Add((New-Result $id $false ($problems -join '; ')))
    }
  }
  return @($res.ToArray())
}

function Invoke-CheckScope([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $stateDir = JoinR $root $Script:StateRel
  $extra = New-Object System.Collections.ArrayList
  if (Test-Path -LiteralPath $stateDir) {
    foreach ($f in (Get-ChildItem -LiteralPath $stateDir -Recurse -File)) {
      $rel = GetRepoRel $root $f.FullName
      $leaf = [IO.Path]::GetFileName($rel)
      $waveLog = ($rel -match ('^' + [regex]::Escape($Script:StateRel) + '/w\d+.*\.log$'))
      $allowed = ($Script:AllowedArtifacts -contains $rel) -or ($rel -like ($Script:StateRel + '/runtime/*')) -or ($leaf -like 'runtime*') -or $waveLog
      if (-not $allowed) { [void]$extra.Add($rel) }
    }
  }
  if ($extra.Count -eq 0) {
    [void]$res.Add((New-Result 'SCOPE-ARTIFACTS' $true ''))
  } else {
    [void]$res.Add((New-Result 'SCOPE-ARTIFACTS' $false ('files outside write scope: ' + ($extra -join ', '))))
  }
  $basePath = JoinR $root ($Script:StateRel + '/frozen-baseline.json')
  if (-not (Test-Path -LiteralPath $basePath)) {
    [void]$res.Add((New-Result 'SCOPE-READONLY' $false 'frozen-baseline.json missing'))
    return @($res.ToArray())
  }
  $base = ([IO.File]::ReadAllText($basePath)) | ConvertFrom-Json
  $changed = New-Object System.Collections.ArrayList
  foreach ($rel in $Script:ReadOnlyAgents) {
    $full = JoinR $root $rel
    $want = [string]$base.files.$rel
    if (-not (Test-Path -LiteralPath $full)) { [void]$changed.Add($rel + ' (missing)'); continue }
    $got = Get-NormalizedHash $full
    if ($want.ToUpperInvariant() -ne $got.ToUpperInvariant()) { [void]$changed.Add($rel) }
  }
  if ($changed.Count -eq 0) {
    [void]$res.Add((New-Result 'SCOPE-READONLY' $true ''))
  } else {
    [void]$res.Add((New-Result 'SCOPE-READONLY' $false ('read-only agent changed: ' + ($changed -join ', '))))
  }
  return @($res.ToArray())
}

function Invoke-CheckRepro([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $a = New-InventoryText $root
  $b = New-InventoryText $root
  if ($a -ceq $b) {
    [void]$res.Add((New-Result 'REPRO-DETERMINISTIC' $true ''))
  } else {
    [void]$res.Add((New-Result 'REPRO-DETERMINISTIC' $false 'two generator runs differ'))
  }
  $p = JoinR $root ($Script:StateRel + '/INVENTORY.jsonl')
  if (Test-Path -LiteralPath $p) {
    $com = $Script:Utf8NoBom.GetString([IO.File]::ReadAllBytes($p))
    if ($com -ceq $a) { [void]$res.Add((New-Result 'REPRO-MATCHES-COMMITTED' $true '')) }
    else { [void]$res.Add((New-Result 'REPRO-MATCHES-COMMITTED' $false 'committed INVENTORY.jsonl differs from a fresh generation')) }
  } else {
    [void]$res.Add((New-Result 'REPRO-MATCHES-COMMITTED' $false 'INVENTORY.jsonl missing'))
  }
  return @($res.ToArray())
}

function Invoke-CheckSync([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $gdir = Join-Path $HOME '.config/opencode'
  if (-not (Test-Path -LiteralPath $gdir)) {
    [void]$res.Add((New-Result 'SYNC-GLOBAL' $false ('global config dir missing: ' + $gdir)))
    return @($res.ToArray())
  }
  $pairs = New-Object System.Collections.ArrayList
  foreach ($f in (Get-AgentFiles $root)) {
    [void]$pairs.Add([pscustomobject]@{ Group = 'agents'; Name = $f.Name; Src = $f.FullName; Dst = (Join-Path (Join-Path $gdir 'agents') $f.Name) })
  }
  foreach ($rel in @('.opencode/plugins/parallel-sisyphus.js', '.opencode/plugins/parallel-sisyphus/core.mjs', '.opencode/plugins/verifier-engine.js')) {
    $src = JoinR $root $rel
    if (Test-Path -LiteralPath $src) {
      $grel = $rel.Substring('.opencode/plugins/'.Length)
      [void]$pairs.Add([pscustomobject]@{ Group = 'plugins'; Name = $grel; Src = $src; Dst = (Join-Path (Join-Path $gdir 'plugins') ($grel -replace '/', '\')) })
    }
  }
  $veDir = JoinR $root '.opencode/plugins/verifier-engine'
  if (Test-Path -LiteralPath $veDir) {
    foreach ($f in (Get-ChildItem -LiteralPath $veDir -Recurse -File)) {
      $sub = GetRepoRel $veDir $f.FullName
      [void]$pairs.Add([pscustomobject]@{ Group = 'plugins'; Name = ('verifier-engine/' + $sub); Src = $f.FullName; Dst = (Join-Path (Join-Path (Join-Path $gdir 'plugins') 'verifier-engine') ($sub -replace '/', '\')) })
    }
  }
  $insDir = JoinR $root '.opencode/instructions'
  if (Test-Path -LiteralPath $insDir) {
    $gIns = Join-Path $gdir '.opencode/instructions'
    if (-not (Test-Path -LiteralPath $gIns)) { $gIns = Join-Path $gdir 'instructions' }
    foreach ($f in (Get-ChildItem -LiteralPath $insDir -Filter '*.md' -File)) {
      [void]$pairs.Add([pscustomobject]@{ Group = 'instructions'; Name = $f.Name; Src = $f.FullName; Dst = (Join-Path $gIns $f.Name) })
    }
  }
  foreach ($grp in @('agents', 'plugins', 'instructions')) {
    $items = @($pairs | Where-Object { $_.Group -eq $grp })
    $id = 'SYNC-' + $grp.ToUpperInvariant()
    if ($items.Count -eq 0) { [void]$res.Add((New-Result $id $false 'no project files in this group')); continue }
    $diff = New-Object System.Collections.ArrayList
    foreach ($it in $items) {
      if (-not (Test-Path -LiteralPath $it.Dst)) { [void]$diff.Add(($it.Name + ' (global missing)')); continue }
      if ((Get-NormalizedHash $it.Src) -ne (Get-NormalizedHash $it.Dst)) { [void]$diff.Add(($it.Name + ' (hash differs)')) }
    }
    if ($diff.Count -eq 0) { [void]$res.Add((New-Result ($id + '-' + $items.Count) $true '')) }
    else { [void]$res.Add((New-Result $id $false ($diff -join ', '))) }
  }
  return @($res.ToArray())
}

function Get-ObjProp($o, [string[]]$names) {
  if ($null -eq $o) { return $null }
  foreach ($n in $names) { if ($null -ne $o.PSObject.Properties[$n]) { return $o.$n } }
  return $null
}

function Invoke-CheckFloor([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $p = JoinR $root ($Script:StateRel + '/agent-tools.json')
  if (-not (Test-Path -LiteralPath $p)) {
    $p2 = JoinR $root 'agent-tools.json'
    if (Test-Path -LiteralPath $p2) { $p = $p2 } else {
      [void]$res.Add((New-Result 'FLOOR-FILE' $false 'agent-tools.json missing'))
      return @($res.ToArray())
    }
  }
  $rawText = [IO.File]::ReadAllText($p)
  $doc = $null
  try { $doc = $rawText | ConvertFrom-Json } catch {
    [void]$res.Add((New-Result 'FLOOR-PARSE' $false 'agent-tools.json is not valid JSON'))
    return @($res.ToArray())
  }
  $rootDoc = $doc
  if ($null -ne $rootDoc -and $null -ne $rootDoc.PSObject.Properties['agents']) { $rootDoc = $rootDoc.agents }
  $list = New-Object System.Collections.ArrayList
  if ($rootDoc -is [System.Array]) {
    foreach ($e in $rootDoc) { if ($null -ne $e) { [void]$list.Add([pscustomobject]@{ Name = $null; Entry = $e }) } }
  } elseif ($null -ne $rootDoc -and $rootDoc -is [pscustomobject]) {
    $props = @($rootDoc.PSObject.Properties)
    $isEntry = $false
    foreach ($k in @('agent', 'name', 'id', 'webfetch', 'websearch', 'mcp_tools', 'tools')) { if ($props.Name -contains $k) { $isEntry = $true } }
    if ($isEntry) {
      [void]$list.Add([pscustomobject]@{ Name = (Get-ObjProp $rootDoc @('agent', 'name', 'id')); Entry = $rootDoc })
    } else {
      foreach ($pr in $props) { [void]$list.Add([pscustomobject]@{ Name = $pr.Name; Entry = $pr.Value }) }
    }
  }
  if ($list.Count -eq 0) {
    [void]$res.Add((New-Result 'FLOOR-EMPTY' $false 'agent-tools.json has no agent entries'))
    return @($res.ToArray())
  }
  $nonVerify = 0
  $badFetch = New-Object System.Collections.ArrayList
  $badSearch = New-Object System.Collections.ArrayList
  $badMcp = New-Object System.Collections.ArrayList
  foreach ($item in $list) {
    $name = [string]$item.Name
    $entry = $item.Entry
    if ([string]::IsNullOrWhiteSpace($name)) { $name = [string](Get-ObjProp $entry @('agent', 'name', 'id')) }
    if ([string]::IsNullOrWhiteSpace($name)) { continue }
    if ($Script:VerificationAgents -contains $name) { continue }
    $role = [string](Get-ObjProp $entry @('role'))
    if ($role -eq 'verify' -or $role -eq 'verifier') { continue }
    $nonVerify++
    $tools = Get-ObjProp $entry @('tools')
    $wf = Get-ObjProp $entry @('webfetch'); if ($null -eq $wf -and $null -ne $tools) { $wf = Get-ObjProp $tools @('webfetch') }
    $ws = Get-ObjProp $entry @('websearch'); if ($null -eq $ws -and $null -ne $tools) { $ws = Get-ObjProp $tools @('websearch') }
    if ($wf -ne $true) { [void]$badFetch.Add($name) }
    if ($ws -ne $true) { [void]$badSearch.Add($name) }
    $mcp = Get-ObjProp $entry @('mcp_tools', 'mcp')
    $mcpCount = 0
    if ($null -ne $mcp) {
      if ($mcp -is [System.Array]) { $mcpCount = @($mcp).Count }
      elseif ($mcp -is [string]) { if ($mcp.Trim().Length -gt 0) { $mcpCount = 1 } }
      elseif ($mcp -is [pscustomobject]) { $mcpCount = @($mcp.PSObject.Properties).Count }
    }
    if ($mcpCount -lt 1) { [void]$badMcp.Add($name) }
  }
  if ($nonVerify -eq 0) {
    [void]$res.Add((New-Result 'FLOOR-COUNT' $false 'no non-verification agents found'))
    return @($res.ToArray())
  }
  [void]$res.Add((New-Result ('FLOOR-COUNT-' + $nonVerify) $true ''))
  if ($badFetch.Count -eq 0) { [void]$res.Add((New-Result 'FLOOR-WEBFETCH' $true '')) } else { [void]$res.Add((New-Result 'FLOOR-WEBFETCH' $false ('webfetch not true: ' + ($badFetch -join ', ')))) }
  if ($badSearch.Count -eq 0) { [void]$res.Add((New-Result 'FLOOR-WEBSEARCH' $true '')) } else { [void]$res.Add((New-Result 'FLOOR-WEBSEARCH' $false ('websearch not true: ' + ($badSearch -join ', ')))) }
  if ($badMcp.Count -eq 0) { [void]$res.Add((New-Result 'FLOOR-MCP' $true '')) } else { [void]$res.Add((New-Result 'FLOOR-MCP' $false ('mcp_tools empty: ' + ($badMcp -join ', ')))) }
  $starFalse = ([regex]::Matches($rawText, '"\*"\s*:\s*false')).Count
  if ($starFalse -eq 0) { [void]$res.Add((New-Result 'FLOOR-STAR-FALSE' $true '')) } else { [void]$res.Add((New-Result 'FLOOR-STAR-FALSE' $false ([string]$starFalse + ' occurrence(s) of "*": false'))) }
  return @($res.ToArray())
}

function Invoke-CheckTests([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $dir = JoinR $root '.opencode/plugins/parallel-sisyphus/test'
  if (-not (Test-Path -LiteralPath $dir)) {
    [void]$res.Add((New-Result 'TESTS-DIR' $false 'parallel-sisyphus/test missing'))
    return @($res.ToArray())
  }
  $viol = New-Object System.Collections.ArrayList
  foreach ($f in (Get-ChildItem -LiteralPath $dir -Recurse -File | Where-Object { $_.Extension -in @('.mjs', '.js') })) {
    $lines = GetFileLines $f.FullName
    for ($i = 0; $i -lt $lines.Count; $i++) {
      $l = $lines[$i]
      if ($l.IndexOf('webfetch', [StringComparison]::OrdinalIgnoreCase) -lt 0) { continue }
      $denies = $false
      if ($l -match 'allow\s*,\s*false|allow\s*===\s*false|allow\b[^;]*\bfalse\b') { $denies = $true }
      if ($l -match '"deny"') { $denies = $true }
      if ($denies) { [void]$viol.Add(($f.Name + ':' + ($i + 1))) }
    }
  }
  if ($viol.Count -eq 0) { [void]$res.Add((New-Result 'TESTS-WEBFETCH-DENY' $true '')) }
  else { [void]$res.Add((New-Result 'TESTS-WEBFETCH-DENY' $false ([string]$viol.Count + ' line(s) assert webfetch deny: ' + (($viol | Select-Object -First 8) -join ', ')))) }
  return @($res.ToArray())
}

function Start-NativeProbe([string]$exe, [string[]]$argList, [string]$workDir) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $parts = @()
  foreach ($a in $argList) {
    if ($a -match '[\s"]') { $parts += ('"' + ($a -replace '"', '\"') + '"') } else { $parts += $a }
  }
  $psi.Arguments = ($parts -join ' ')
  if (-not [string]::IsNullOrWhiteSpace($workDir)) { $psi.WorkingDirectory = $workDir }
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $outTask = $proc.StandardOutput.ReadToEndAsync()
  $errTask = $proc.StandardError.ReadToEndAsync()
  return [pscustomobject]@{ Proc = $proc; OutTask = $outTask; ErrTask = $errTask }
}

function Invoke-CheckProbeStability([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $probe = JoinR $root 'scripts/probe-agent-tools.ps1'
  if (-not (Test-Path -LiteralPath $probe)) {
    [void]$res.Add((New-Result 'STAB-PROBE-FILE' $false 'scripts/probe-agent-tools.ps1 missing'))
    return @($res.ToArray())
  }
  $exe = (Get-Process -Id $PID).Path
  if ([string]::IsNullOrWhiteSpace($exe)) { $exe = Join-Path $PSHOME 'powershell.exe' }
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('acaudit-stab-' + [guid]::NewGuid().ToString('N'))
  $procs = New-Object System.Collections.ArrayList
  try {
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    for ($i = 1; $i -le 3; $i++) {
      $out = Join-Path $tmp ('stab-' + $i + '.json')
      $rt = Join-Path $tmp ('rt-' + $i)
      $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $probe, '-Agent', 'Verifier-Worker', '-Tools', 'webfetch,websearch', '-Out', $out, '-RuntimeDir', $rt, '-Cwd', $root, '-RunTimeoutSec', '240')
      $p = Start-NativeProbe $exe $argList $root
      [void]$procs.Add([pscustomobject]@{ Handle = $p; Out = $out })
    }
    $deadline = (Get-Date).AddSeconds(330)
    foreach ($pr in $procs) {
      $remain = [int]([Math]::Max(1000, (($deadline - (Get-Date)).TotalSeconds) * 1000))
      if (-not $pr.Handle.Proc.WaitForExit($remain)) { try { $pr.Handle.Proc.Kill() } catch { } }
    }
    $codes = @()
    foreach ($pr in $procs) {
      try { $pr.Handle.Proc.WaitForExit(5000) | Out-Null; $codes += $pr.Handle.Proc.ExitCode } catch { $codes += -1 }
    }
    $okProc = @($codes | Where-Object { $_ -eq 0 }).Count
    if ($okProc -eq 3) { [void]$res.Add((New-Result 'STAB-PROCESS-3' $true '')) }
    else { [void]$res.Add((New-Result 'STAB-PROCESS' $false ('exit codes: ' + ($codes -join ',')))) }
    $webOk = 0
    foreach ($pr in $procs) {
      if (-not (Test-Path -LiteralPath $pr.Out)) { continue }
      try { $doc = (Get-Content -LiteralPath $pr.Out -Raw) | ConvertFrom-Json } catch { continue }
      foreach ($cls in @($doc.classes)) {
        foreach ($cell in @($cls.cells)) {
          if ($cell.group -ne 'web') { continue }
          if ($cell.ok -eq $true) {
            $n = 0
            if ($null -ne $cell.PSObject.Properties['called_count']) { $n = [int]$cell.called_count }
            if ($n -lt 1) { $n = @($cell.called_tools).Count }
            $webOk += $n
          }
        }
      }
    }
    if ($webOk -ge 6) { [void]$res.Add((New-Result ('STAB-WEB-' + $webOk) $true '')) }
    else { [void]$res.Add((New-Result 'STAB-WEB' $false ('web tool observations ok=' + $webOk + ' (expected 6)'))) }
  } catch {
    [void]$res.Add((New-Result 'STAB-ERROR' $false $_.Exception.Message))
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
  return @($res.ToArray())
}

function Get-CrossCells($doc) {
  $cells = New-Object System.Collections.ArrayList
  if ($null -eq $doc) { return @() }
  foreach ($cls in @($doc.classes)) { foreach ($cell in @($cls.cells)) { if ($null -ne $cell) { [void]$cells.Add($cell) } } }
  foreach ($cell in @($doc.cells)) { if ($null -ne $cell) { [void]$cells.Add($cell) } }
  if ($cells.Count -eq 0 -and $doc -is [pscustomobject]) {
    foreach ($pr in @($doc.PSObject.Properties)) {
      $v = $pr.Value
      if ($v -is [pscustomobject] -and ($null -ne $v.PSObject.Properties['available'] -or $null -ne $v.PSObject.Properties['called'])) {
        [void]$cells.Add([pscustomobject]@{ group = $pr.Name; available = $v.available; called = $v.called; called_count = $v.called_count; tools = $v.tools })
      }
    }
  }
  return @($cells.ToArray())
}

function Test-Truthy($v) {
  if ($v -eq $true) { return $true }
  if ($v -is [string] -and $v.Trim().ToLowerInvariant() -eq 'true') { return $true }
  return $false
}

function Invoke-CheckCrossProject([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $state = JoinR $root $Script:StateRel
  $ctrlPath = Join-Path $state 'cross-project-control.json'
  $postPath = Join-Path $state 'cross-project-post.json'
  $ctrl = $null; $post = $null
  if (-not (Test-Path -LiteralPath $ctrlPath)) { [void]$res.Add((New-Result 'CP-CONTROL-FILE' $false 'cross-project-control.json missing')) }
  else { try { $ctrl = (Get-Content -LiteralPath $ctrlPath -Raw) | ConvertFrom-Json } catch { [void]$res.Add((New-Result 'CP-CONTROL-PARSE' $false 'control json invalid')) } }
  if (-not (Test-Path -LiteralPath $postPath)) { [void]$res.Add((New-Result 'CP-POST-FILE' $false 'cross-project-post.json missing')) }
  else { try { $post = (Get-Content -LiteralPath $postPath -Raw) | ConvertFrom-Json } catch { [void]$res.Add((New-Result 'CP-POST-PARSE' $false 'post json invalid')) } }
  if ($null -ne $ctrl) {
    $web = @(Get-CrossCells $ctrl | Where-Object { $_.group -eq 'web' -or $_.group -eq 'webfetch' -or $_.group -eq 'websearch' })
    $available = @($web | Where-Object { Test-Truthy $_.available })
    if ($web.Count -gt 0 -and $available.Count -eq 0) { [void]$res.Add((New-Result 'CP-CONTROL-WEB' $true '')) }
    else { [void]$res.Add((New-Result 'CP-CONTROL-WEB' $false ('expected web available=false; cells=' + $web.Count + ' available=' + $available.Count))) }
  }
  if ($null -ne $post) {
    $cells = @(Get-CrossCells $post)
    $webCalled = @($cells | Where-Object { ($_.group -eq 'web' -or $_.group -eq 'webfetch' -or $_.group -eq 'websearch') -and (Test-Truthy $_.called) })
    $mcpCalled = @($cells | Where-Object { $_.group -eq 'mcp' -and (Test-Truthy $_.called) })
    if ($webCalled.Count -gt 0) { [void]$res.Add((New-Result 'CP-POST-WEB' $true '')) } else { [void]$res.Add((New-Result 'CP-POST-WEB' $false 'no web cell with called=true')) }
    if ($mcpCalled.Count -gt 0) { [void]$res.Add((New-Result 'CP-POST-MCP' $true '')) } else { [void]$res.Add((New-Result 'CP-POST-MCP' $false 'no mcp cell with called=true')) }
  }
  return @($res.ToArray())
}

function Copy-FixtureTree([string]$srcRoot, [string]$dstRoot) {
  New-Item -ItemType Directory -Path (Join-Path $dstRoot '.opencode/agents') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $dstRoot '.omo') -Force | Out-Null
  foreach ($f in (Get-ChildItem -LiteralPath (JoinR $srcRoot '.opencode/agents') -Filter '*.md' -File)) {
    Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $dstRoot '.opencode/agents') -Force
  }
  $srcPl = JoinR $srcRoot '.opencode/plugins'
  $dstPl = Join-Path $dstRoot '.opencode/plugins'
  New-Item -ItemType Directory -Path $dstPl -Force | Out-Null
  foreach ($f in (Get-ChildItem -LiteralPath $srcPl -Recurse -File)) {
    $rel = GetRepoRel $srcRoot $f.FullName
    if ($rel -match '/(test|e2e|\.test)/') { continue }
    if ($f.Extension -notin @('.js', '.mjs')) { continue }
    $sub = $rel.Substring('.opencode/plugins/'.Length)
    $target = Join-Path $dstPl ($sub -replace '/', [IO.Path]::DirectorySeparatorChar)
    $tdir = Split-Path -Parent $target
    if (-not (Test-Path -LiteralPath $tdir)) { New-Item -ItemType Directory -Path $tdir -Force | Out-Null }
    Copy-Item -LiteralPath $f.FullName -Destination $target -Force
  }
  Copy-Item -LiteralPath (JoinR $srcRoot 'opencode.jsonc') -Destination (Join-Path $dstRoot 'opencode.jsonc') -Force
  Copy-Item -LiteralPath (JoinR $srcRoot '.omo/omo.jsonc') -Destination (Join-Path $dstRoot '.omo/omo.jsonc') -Force
}

function Invoke-AuditChildCheck([string]$exe, [string]$scriptPath, [string]$root, [string]$check) {
  $o = [IO.Path]::GetTempFileName()
  $e = [IO.Path]::GetTempFileName()
  try {
    $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $scriptPath + '"'), '-Root', ('"' + $root + '"'), '-Check', $check)
    $p = Start-Process -FilePath $exe -ArgumentList $argList -RedirectStandardOutput $o -RedirectStandardError $e -NoNewWindow -PassThru -Wait
    $txt = ''
    if (Test-Path -LiteralPath $o) { $txt += [IO.File]::ReadAllText($o) }
    if (Test-Path -LiteralPath $e) { $txt += [IO.File]::ReadAllText($e) }
    return [pscustomobject]@{ Code = $p.ExitCode; Output = $txt }
  } finally {
    Remove-Item -LiteralPath $o, $e -Force -ErrorAction SilentlyContinue
  }
}

function Invoke-CheckSelfTest([string]$root) {
  $res = New-Object System.Collections.ArrayList
  $tmp = Join-Path ([IO.Path]::GetTempPath()) ('acaudit-selftest-' + [guid]::NewGuid().ToString('N'))
  try {
    New-Item -ItemType Directory -Path $tmp -Force | Out-Null
    Copy-FixtureTree $root $tmp
    $state = JoinR $tmp $Script:StateRel
    New-Item -ItemType Directory -Path $state -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $state 'frozen-baseline.json'), (New-BaselineText $tmp), $Script:Utf8NoBom)
    [IO.File]::WriteAllText((Join-Path $state 'INVENTORY.jsonl'), (New-InventoryText $tmp), $Script:Utf8NoBom)
    $delta = "# DELTA`n`n| ID | item | status |`n|----|------|--------|`n| D1 | agent tools | RESOLVED |`n| D2 | inventory | RESOLVED |`n"
    [IO.File]::WriteAllText((Join-Path $state 'DELTA.md'), $delta, $Script:Utf8NoBom)

    $exe = (Get-Process -Id $PID).Path
    if ([string]::IsNullOrWhiteSpace($exe)) { $exe = Join-Path $PSHOME 'powershell.exe' }
    $scriptPath = $PSCommandPath
    if ([string]::IsNullOrWhiteSpace($scriptPath)) { $scriptPath = $MyInvocation.MyCommand.Path }

    # Baseline sanity: each check must pass on the clean fixture before a defect is injected.
    $clean = @{}
    foreach ($chk in @('Frozen', 'Inventory', 'Delta', 'PromptHints')) {
      $r = Invoke-AuditChildCheck $exe $scriptPath $tmp $chk
      $clean[$chk] = [int]$r.Code
    }

    $agentPath = Join-Path $tmp '.opencode/agents/Verifier-Sisyphus.md'
    $origAgent = [IO.File]::ReadAllText($agentPath)
    $alines = $origAgent -split "`r?`n"
    $close = -1; $seen = 0
    for ($i = 0; $i -lt $alines.Count; $i++) {
      if ($alines[$i].Trim() -eq '---') { $seen++; if ($seen -eq 2) { $close = $i; break } }
    }
    if ($close -lt 0) { $close = $alines.Count }
    $mut = New-Object System.Collections.ArrayList
    for ($i = 0; $i -lt $alines.Count; $i++) {
      if ($i -eq $close) { [void]$mut.Add('  webfetch: false') }
      [void]$mut.Add($alines[$i])
    }
    [IO.File]::WriteAllText($agentPath, ($mut -join "`r`n"), $Script:Utf8NoBom)
    $r1 = Invoke-AuditChildCheck $exe $scriptPath $tmp 'Frozen'
    [IO.File]::WriteAllText($agentPath, $origAgent, $Script:Utf8NoBom)
    if ($clean['Frozen'] -ne 0) { [void]$res.Add((New-Result 'SELFTEST-1-AGENT-MUTATION' $false ('clean fixture did not pass Frozen: exit ' + $clean['Frozen']))) }
    elseif ($r1.Code -eq 1) { [void]$res.Add((New-Result 'SELFTEST-1-AGENT-MUTATION' $true '')) }
    else { [void]$res.Add((New-Result 'SELFTEST-1-AGENT-MUTATION' $false ('expected exit 1, got ' + $r1.Code))) }

    $invPath = Join-Path $state 'INVENTORY.jsonl'
    $invOrig = [IO.File]::ReadAllText($invPath)
    $invLines = $invOrig -split "`n"
    $keep = New-Object System.Collections.ArrayList
    $skipped = $false
    foreach ($l in $invLines) {
      if (-not $skipped -and $l.Trim().Length -gt 0) { $skipped = $true; continue }
      [void]$keep.Add($l)
    }
    [IO.File]::WriteAllText($invPath, ($keep -join "`n"), $Script:Utf8NoBom)
    $r2 = Invoke-AuditChildCheck $exe $scriptPath $tmp 'Inventory'
    [IO.File]::WriteAllText($invPath, $invOrig, $Script:Utf8NoBom)
    if ($clean['Inventory'] -ne 0) { [void]$res.Add((New-Result 'SELFTEST-2-INVENTORY-LINE' $false ('clean fixture did not pass Inventory: exit ' + $clean['Inventory']))) }
    elseif ($r2.Code -eq 1) { [void]$res.Add((New-Result 'SELFTEST-2-INVENTORY-LINE' $true '')) }
    else { [void]$res.Add((New-Result 'SELFTEST-2-INVENTORY-LINE' $false ('expected exit 1, got ' + $r2.Code))) }

    $dpath = Join-Path $state 'DELTA.md'
    $dorig = [IO.File]::ReadAllText($dpath)
    $dmut = $dorig.Replace('RESOLVED', '')
    [IO.File]::WriteAllText($dpath, $dmut, $Script:Utf8NoBom)
    $r3 = Invoke-AuditChildCheck $exe $scriptPath $tmp 'Delta'
    [IO.File]::WriteAllText($dpath, $dorig, $Script:Utf8NoBom)
    if ($clean['Delta'] -ne 0) { [void]$res.Add((New-Result 'SELFTEST-3-DELTA-MARKER' $false ('clean fixture did not pass Delta: exit ' + $clean['Delta']))) }
    elseif ($r3.Code -eq 1) { [void]$res.Add((New-Result 'SELFTEST-3-DELTA-MARKER' $true '')) }
    else { [void]$res.Add((New-Result 'SELFTEST-3-DELTA-MARKER' $false ('expected exit 1, got ' + $r3.Code))) }

    $prevEmpty = [Environment]::GetEnvironmentVariable('AUDIT_HINT_EMPTY', 'Process')
    [Environment]::SetEnvironmentVariable('AUDIT_HINT_EMPTY', '1', 'Process')
    $r4 = Invoke-AuditChildCheck $exe $scriptPath $tmp 'PromptHints'
    if ([string]::IsNullOrEmpty($prevEmpty)) { [Environment]::SetEnvironmentVariable('AUDIT_HINT_EMPTY', $null, 'Process') }
    else { [Environment]::SetEnvironmentVariable('AUDIT_HINT_EMPTY', $prevEmpty, 'Process') }
    if ($clean['PromptHints'] -ne 0) { [void]$res.Add((New-Result 'SELFTEST-4-HINT-LIST' $false ('clean fixture did not pass PromptHints: exit ' + $clean['PromptHints']))) }
    elseif ($r4.Code -eq 1) { [void]$res.Add((New-Result 'SELFTEST-4-HINT-LIST' $true '')) }
    else { [void]$res.Add((New-Result 'SELFTEST-4-HINT-LIST' $false ('expected exit 1, got ' + $r4.Code))) }
  } catch {
    [void]$res.Add((New-Result 'SELFTEST-ERROR' $false $_.Exception.Message))
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  }
  return @($res.ToArray())
}

# ---------------------------------------------------------------- dispatch

$results = @()
switch ($Check) {
  'Surfaces'       { $results = @(Invoke-CheckSurfaces $Root) }
  'Inventory'      { if ($Emit) { [IO.File]::WriteAllText((JoinR $Root ($Script:StateRel + '/INVENTORY.jsonl')), (New-InventoryText $Root), $Script:Utf8NoBom); $results = @(New-Result 'EMIT-INVENTORY' $true '') } else { $results = @(Invoke-CheckInventory $Root) } }
  'Agents'         { $results = @(Invoke-CheckAgents $Root) }
  'PermissionKeys' { $results = @(Invoke-CheckPermissionKeys $Root) }
  'Mcp'            { $results = @(Invoke-CheckMcp $Root) }
  'EnvGates'       { $results = @(Invoke-CheckEnvGates $Root) }
  'Hooks'          { $results = @(Invoke-CheckHooks $Root) }
  'PromptHints'    { $results = @(Invoke-CheckPromptHints $Root) }
  'ProbeMatrix'    { $results = @(Invoke-CheckProbeMatrix $Root) }
  'Delta'          { $results = @(Invoke-CheckDelta $Root) }
  'Fixes'          { $results = @(Invoke-CheckFixes $Root) }
  'Residual'       { $results = @(Invoke-CheckResidual $Root) }
  'Frozen'         { if ($Emit) { [IO.File]::WriteAllText((JoinR $Root ($Script:StateRel + '/frozen-baseline.json')), (New-BaselineText $Root), $Script:Utf8NoBom); $results = @(New-Result 'EMIT-BASELINE' $true '') } else { $results = @(Invoke-CheckFrozen $Root) } }
  'Scope'          { $results = @(Invoke-CheckScope $Root) }
  'SelfTest'       { $results = @(Invoke-CheckSelfTest $Root) }
  'Repro'          { $results = @(Invoke-CheckRepro $Root) }
  'Sync'           { $results = @(Invoke-CheckSync $Root) }
  'Floor'          { $results = @(Invoke-CheckFloor $Root) }
  'Tests'          { $results = @(Invoke-CheckTests $Root) }
  'ProbeStability' { $results = @(Invoke-CheckProbeStability $Root) }
  'CrossProject'   { $results = @(Invoke-CheckCrossProject $Root) }
}

$anyFail = $false
foreach ($r in $results) {
  if ($r.Ok) {
    Write-Output ('PASS ' + $r.Id)
  } else {
    $anyFail = $true
    $reason = $r.Reason
    if ([string]::IsNullOrWhiteSpace($reason)) { $reason = 'failed' }
    Write-Output ('FAIL ' + $r.Id + ' ' + $reason)
  }
}

if ($anyFail) { exit 1 } else { exit 0 }
