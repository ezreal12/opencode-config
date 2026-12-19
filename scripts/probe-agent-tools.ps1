<#
.SYNOPSIS
  Measures whether an OpenCode agent session can actually call a set of tools.

.DESCRIPTION
  Runs `opencode run --agent <Agent> --auto --format json <prompt>` and parses the raw
  JSON event stream. A tool counts as `ok` only when a tool part for it exists, its state
  status is `completed`, and its state carries no error. Exit code 0 means every requested
  tool is ok; exit code 1 means at least one tool is not ok.

  `-SpawnGrandchild` asks the probed agent to open a depth-2 Run with vs_plan/vs_start and
  to have the grandchildren perform the same calls. Grandchild observations are read from
  the child transcript (vs_wait / vs_report relay) and are tagged evidence=relayed_report.

  Each run stamps its transcript, stderr and stdin files with the process id and a guid,

.PARAMETER Agent
  Agent name passed to `opencode run --agent`.

.PARAMETER Tools
  Comma-separated tool names to probe, for example: read,grep,glob,bash,webfetch

.PARAMETER SpawnGrandchild
  Probe depth 2 instead of the direct child session.

.PARAMETER Out
  Result JSON. Existing classes are kept; the entry for the same class name is replaced.

.PARAMETER RuntimeDir
  Directory for raw transcripts and stderr captures.

.PARAMETER Class
  Class label written to the result JSON (child | grandchild).

.PARAMETER RunTimeoutSec
  Per-run wall clock limit. A run that exceeds it is killed and recorded as timed_out.

.PARAMETER NoExa
  Sets OPENCODE_ENABLE_EXA to an empty value for the child process only, then restores it.
.PARAMETER Cwd
  Working directory for the child opencode process. Defaults to the current directory.

.PARAMETER ExpectUnavailable
  Invert the final verdict: exit 0 when every requested tool is absent, exit 1 when any requested tool is available.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Agent,
  [Parameter(Mandatory = $true)][string[]]$Tools,
  [switch]$SpawnGrandchild,
  [string]$Out = '.opencode/state/agent-capability-audit-2026-11/runtime-probe.json',
  [string]$RuntimeDir = '.opencode/state/agent-capability-audit-2026-11/runtime',
  [string]$Class = 'child',
  [int]$RunTimeoutSec = 900,
  [switch]$NoExa,
  [string]$Cwd = '',
  [switch]$ExpectUnavailable
)

$ErrorActionPreference = 'Stop'

$RootCwd = (Get-Location).Path
if (-not [string]::IsNullOrWhiteSpace($Cwd)) {
  $RootCwd = (Resolve-Path -LiteralPath $Cwd).Path
}

$toolList = @()
foreach ($t in $Tools) {
  foreach ($piece in ($t -split ',')) {
    $name = $piece.Trim()
    if ($name) { $toolList += $name }
  }
}
if ($toolList.Count -eq 0) { Write-Error 'No tools requested.'; exit 1 }

function Get-ToolGroup {
  param([string]$ToolName)
  switch -Regex ($ToolName) {
    '^(read|grep|glob)$' { return 'file' }
    '^bash$' { return 'bash' }
    '^(webfetch|websearch)$' { return 'web' }
    '^(markmap_|graphify_|playwright_|chrome-devtools_)' { return 'mcp' }
    '^(vs_view|vs_wait|vs_control|session_)' { return 'session' }
    '^(vs_plan|vs_start|task|call_omo_agent)$' { return 'delegate' }
    default { return 'other' }
  }
}

$groupOrder = @('file', 'bash', 'web', 'mcp', 'session', 'delegate', 'other')

$toolHint = @{
  'read'                   = 'call read with filePath AGENTS.md and limit 1'
  'grep'                   = 'call grep with pattern verifier and path docs'
  'glob'                   = 'call glob with pattern README.md'
  'bash'                   = 'call bash with command echo probe and timeout 10000'
  'webfetch'               = 'call webfetch with url https://example.com'
  'websearch'              = 'call websearch with query opencode agent tools'
  'markmap_list_mindmaps'  = 'call markmap_list_mindmaps with limit 1'
  'vs_view'                = 'call vs_view with mode runs'
  'vs_plan'                = 'call vs_plan with a plan that has objective probe and 2 independent tasks'
}

function New-ProbePrompt {
  param([string[]]$ToolNames)
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('Capability probe. Perform exactly the tool calls below, one time each, and nothing else. ')
  [void]$sb.Append('If a tool does not exist in your tool list, do not invent it and do not call a substitute. ')
  [void]$sb.Append('Do not create child runs unless vs_plan is one of the requested tools. Do not write files. ')
  [void]$sb.Append('Then output one line per requested tool in this exact form: ')
  [void]$sb.Append('TOOL=name STATE=ok-or-error-or-unavailable EXCERPT=first 100 characters of the tool result. ')
  [void]$sb.Append('Never call vs_start, vs_wait or vs_control. If vs_plan is requested, validate the plan and stop. ')
  [void]$sb.Append('Requested tools: ')
  foreach ($name in $ToolNames) {
    $hint = 'call it once with a minimal harmless input'
    if ($toolHint.ContainsKey($name)) { $hint = $toolHint[$name] }
    [void]$sb.Append('[' + $name + ': ' + $hint + '] ')
  }
  return $sb.ToString()
}

function Invoke-OpencodeRun {
  param([string]$AgentName, [string]$Prompt, [string]$Tag, [hashtable]$EnvSet)

  New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
  $outFile = Join-Path $RuntimeDir ('probe-' + $Tag + '.json')
  $errFile = Join-Path $RuntimeDir ('probe-' + $Tag + '.err.txt')
  $inFile = Join-Path $RuntimeDir ('probe-' + $Tag + '.stdin.txt')
  Set-Content -LiteralPath $inFile -Value '' -Encoding ASCII

  $argList = @('run', '--agent', $AgentName, '--auto', '--format', 'json', $Prompt)

  $saved = @{}
  if ($EnvSet) {
    foreach ($k in $EnvSet.Keys) {
      $saved[$k] = [Environment]::GetEnvironmentVariable($k, 'Process')
      [Environment]::SetEnvironmentVariable($k, $EnvSet[$k], 'Process')
    }
  }

  $timedOut = $false
  $exitCode = $null
  try {
    $p = Start-Process -FilePath 'opencode' -ArgumentList $argList -RedirectStandardInput $inFile -RedirectStandardOutput $outFile -RedirectStandardError $errFile -NoNewWindow -WorkingDirectory $RootCwd -PassThru
    $p | Wait-Process -Timeout $RunTimeoutSec -ErrorAction SilentlyContinue
    $p.Refresh()
    if (-not $p.HasExited) {
      $timedOut = $true
      try { $p.Kill() } catch { }
      $p.WaitForExit(10000) | Out-Null
    }
    $p.Refresh()
    if ($p.HasExited) { $exitCode = $p.ExitCode }
  }
  finally {
    foreach ($k in $saved.Keys) {
      [Environment]::SetEnvironmentVariable($k, $saved[$k], 'Process')
    }
  }

  return [pscustomobject]@{
    ExitCode  = $exitCode
    TimedOut  = $timedOut
    OutFile   = $outFile
    ErrFile   = $errFile
    StdinFile = $inFile
    Tag       = $Tag
  }
}

function ConvertFrom-JsonEscaped {
  param([string]$Escaped)
  $raw = $Escaped
  if ($raw.Length -gt 1200) { $raw = $raw.Substring(0, 1200) }
  while ($raw.Length -gt 0 -and $raw.EndsWith('\')) { $raw = $raw.Substring(0, $raw.Length - 1) }
  $tail = [regex]::Match($raw, '\\u[0-9a-fA-F]{0,3}$')
  if ($tail.Success) { $raw = $raw.Substring(0, $raw.Length - $tail.Length) }
  try { return (ConvertFrom-Json ('"' + $raw + '"')) } catch { return $raw }
}

function Get-StateSlice {
  param([string]$Line)
  $idx = $Line.IndexOf('"state":{')
  if ($idx -lt 0) { return $null }
  $start = $Line.IndexOf('{', $idx)
  $depth = 0
  for ($c = $start; $c -lt $Line.Length; $c++) {
    $ch = $Line[$c]
    if ($ch -eq '{') { $depth++ }
    elseif ($ch -eq '}') {
      $depth--
      if ($depth -eq 0) { return $Line.Substring($start, $c - $start + 1) }
    }
  }
  return $Line.Substring($start)
}

function Get-TranscriptObservations {
  param([string]$File)

  $obs = @{}
  $texts = New-Object System.Collections.ArrayList
  $errors = New-Object System.Collections.ArrayList

  if (-not (Test-Path -LiteralPath $File)) { return [pscustomobject]@{ Tools = $obs; Texts = $texts; Errors = $errors; Lines = 0 } }

  $lines = [System.IO.File]::ReadAllLines((Resolve-Path -LiteralPath $File).Path, [System.Text.Encoding]::UTF8)
  foreach ($line in $lines) {
    if ($line -match '"type":"tool_use"') {
      $m = [regex]::Match($line, '"part":\{"type":"tool","tool":"([^"]+)"')
      if (-not $m.Success) { continue }
      $name = $m.Groups[1].Value
      $state = Get-StateSlice -Line $line
      $status = $null
      $errText = $null
      $excerpt = $null
      if ($state) {
        $sm = [regex]::Match($state, '"status":"([a-zA-Z]+)"')
        if ($sm.Success) { $status = $sm.Groups[1].Value }
        $em = [regex]::Match($state, '"error":"((?:[^"\\]|\\.)*)"')
        if ($em.Success) { $errText = ConvertFrom-JsonEscaped -Escaped $em.Groups[1].Value }
        elseif ($state -match '"error":\s*\{') { $errText = 'error object present' }
        $om = [regex]::Match($state, '"output":"((?:[^"\\]|\\.)*)"')
        if ($om.Success) { $excerpt = ConvertFrom-JsonEscaped -Escaped $om.Groups[1].Value }
      }
      if (-not $obs.ContainsKey($name)) {
        $obs[$name] = New-Object System.Collections.ArrayList
      }
      [void]$obs[$name].Add([pscustomobject]@{
          tool    = $name
          status  = $status
          error   = $errText
          excerpt = $excerpt
        })
    }
    elseif ($line -match '"type":"text"') {
      $tm = [regex]::Match($line, '"text":"((?:[^"\\]|\\.)*)"')
      if ($tm.Success) { [void]$texts.Add((ConvertFrom-JsonEscaped -Escaped $tm.Groups[1].Value)) }
    }
    elseif ($line -match '"type":"error"') {
      [void]$errors.Add($line.Substring(0, [Math]::Min(400, $line.Length)))
    }
  }

  return [pscustomobject]@{ Tools = $obs; Texts = $texts; Errors = $errors; Lines = $lines.Count }
}

function Get-FirstExcerpt {
  param($Parts, [int]$Len = 100)
  foreach ($p in $Parts) {
    if ($p.excerpt) {
      $one = ($p.excerpt -replace '\s+', ' ').Trim()
      if ($one.Length -gt $Len) { $one = $one.Substring(0, $Len) }
      return $one
    }
  }
  return $null
}

function Get-RelayLines {
  param($Texts, [string[]]$ToolNames)
  $found = @{}
  foreach ($t in $Texts) {
    foreach ($name in $ToolNames) {
      $pattern = 'TOOL=' + [regex]::Escape($name) + '\s+STATE=([A-Za-z]+)(?:\s+EXCERPT=(.*))?'
      $m = [regex]::Match($t, $pattern)
      if ($m.Success -and -not $found.ContainsKey($name)) {
        $stateVal = $m.Groups[1].Value
        $ex = $m.Groups[2].Value
        if ($ex) { $ex = ($ex -split "`n")[0]; if ($ex.Length -gt 140) { $ex = $ex.Substring(0, 140) } }
        $found[$name] = [pscustomobject]@{ state = $stateVal; excerpt = $ex }
      }
    }
  }
  return $found
}

function New-Cells {
  param($Obs, [string[]]$ToolNames, $Relay, [string]$Evidence, [string]$RunErrorHint, [int]$Depth = 1)

  $byGroup = @{}
  foreach ($name in $ToolNames) {
    $g = Get-ToolGroup -ToolName $name
    if (-not $byGroup.ContainsKey($g)) { $byGroup[$g] = New-Object System.Collections.ArrayList }
    [void]$byGroup[$g].Add($name)
  }

  $cells = New-Object System.Collections.ArrayList
  foreach ($g in $groupOrder) {
    if (-not $byGroup.ContainsKey($g)) { continue }
    $names = @($byGroup[$g])
    $called = New-Object System.Collections.ArrayList
    $allOk = $true
    $firstError = $null
    $excerpt = $null
    $available = $false
    $usedParts = $false
    $usedRelay = $false

    foreach ($name in $names) {
      $parts = $null
      if ($Obs.Tools.ContainsKey($name)) { $parts = @($Obs.Tools[$name]) }
      $relayHit = [bool]($Relay -and $Relay.ContainsKey($name))
      # Depth 2: the grandchild report is the primary evidence. The child transcript only shows
      # what the child itself called, which is depth 1.
      $preferRelay = ($relayHit -and $Depth -ge 2)
      if ($preferRelay -or (($parts -eq $null -or $parts.Count -eq 0) -and $relayHit)) {
        $usedRelay = $true
        $r = $Relay[$name]
        if ($r.state -eq 'ok') { $available = $true; [void]$called.Add($name) }
        else { $allOk = $false; if (-not $firstError) { $firstError = $name + ': relay state ' + $r.state } }
        if (-not $excerpt -and $r.excerpt) { $excerpt = $r.excerpt }
      }
      elseif ($parts -and $parts.Count -gt 0) {
        $usedParts = $true
        [void]$called.Add($name)
        $available = $true
        $nameOk = $true
        foreach ($p in $parts) {
          if ($p.error) { $nameOk = $false; if (-not $firstError) { $firstError = $name + ': ' + $p.error } }
          if ($p.status -and $p.status -ne 'completed') { $nameOk = $false; if (-not $firstError) { $firstError = $name + ': status ' + $p.status } }
        }
        if (-not $nameOk) { $allOk = $false }
        if (-not $excerpt) { $excerpt = Get-FirstExcerpt -Parts $parts }
      }
      else {
        $allOk = $false
        $msg = $name + ': no tool part in transcript'
        if ($RunErrorHint) { $msg = $msg + ' | run errors: ' + $RunErrorHint }
        if (-not $firstError) { $firstError = $msg }
      }
    }

    if ($firstError -and $g -eq 'bash' -and $firstError -match 'fable-method') {
      $firstError = $firstError + ' | probe_mode:root_session_guard'
    }

    $cellEvidence = $Evidence
    if ($usedParts -and $usedRelay) { $cellEvidence = 'mixed_child_transcript_and_relay' }
    elseif ($usedParts) { $cellEvidence = 'child_transcript' }
    elseif ($usedRelay) { $cellEvidence = 'relayed_report' }
    else { $cellEvidence = 'none' }

    [void]$cells.Add([pscustomobject]@{
        group           = $g
        tools           = $names
        depth           = $Depth
        available       = $available
        called          = [bool]($called.Count -gt 0)
        called_tools    = @($called)
        called_count    = $called.Count
        ok              = [bool]($available -and $allOk)
        result_nonempty = [bool]($excerpt)
        error           = $firstError
        result_excerpt  = $excerpt
        evidence        = $cellEvidence
        measured_at     = (Get-Date).ToString('o')
      })
  }
  return $cells
}

function Merge-Result {
  param([string]$ClassLabel, [string]$AgentName, [int]$Depth, $Run, $Cells, [string[]]$ToolNames, $TranscriptPath, [string]$EnvNote, [string]$Cwd, [string]$AgentSource, [bool]$Called, [bool]$ResultNonEmpty)

  $doc = $null
  if (Test-Path -LiteralPath $Out) {
    try { $doc = Get-Content -LiteralPath $Out -Raw | ConvertFrom-Json } catch { $doc = $null }
  }
  if (-not $doc) {
    $doc = [pscustomobject]@{
      schema_version = 1
      agent          = $AgentName
      generated_at   = (Get-Date).ToString('o')
      classes        = @()
    }
  }
  $kept = @()
  if ($doc.classes) { $kept = @($doc.classes | Where-Object { $_.class -ne $ClassLabel }) }

  $entry = [pscustomobject]@{
    class           = $ClassLabel
    agent           = $AgentName
    agent_source    = $AgentSource
    cwd             = $Cwd
    depth           = $Depth
    called          = $Called
    result_nonempty = $ResultNonEmpty
    run_exit        = $Run.ExitCode
    timed_out       = [bool]$Run.TimedOut
    transcript      = $TranscriptPath
    requested       = $ToolNames
    env_note        = $EnvNote
    cells           = @($Cells)
    measured_at     = (Get-Date).ToString('o')
  }
  $doc.classes = @($kept + $entry)
  $doc.generated_at = (Get-Date).ToString('o')

  $dir = Split-Path -Parent $Out
  if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $doc | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $Out -Encoding UTF8
  return $doc
}

function Get-AgentSource([string]$cwd, [string]$agentName) {
  $proj = Join-Path (Join-Path $cwd '.opencode/agents') ($agentName + '.md')
  if (Test-Path -LiteralPath $proj) { return 'project' }
  $glob = Join-Path (Join-Path $HOME '.config/opencode/agents') ($agentName + '.md')
  if (Test-Path -LiteralPath $glob) { return 'global' }
  return 'unknown'
}

# ---- main ---------------------------------------------------------------

$stamp = (Get-Date).ToString('yyyyMMdd-HHmmss') + '-' + $PID + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
$prompt = New-ProbePrompt -ToolNames $toolList

if ($SpawnGrandchild) {
  $half = [int][Math]::Ceiling($toolList.Count / 2)
  $first = @($toolList[0..($half - 1)])
  $second = @()
  if ($toolList.Count -gt $half) { $second = @($toolList[$half..($toolList.Count - 1)]) }
  if ($second.Count -eq 0) { $second = @($toolList[0]) }

  $p1 = New-ProbePrompt -ToolNames $first
  $p2 = New-ProbePrompt -ToolNames $second

  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('Depth 2 probe. Open a Run with the vs_plan tool, then vs_start, then vs_wait, then vs_view with mode report. ')
  [void]$sb.Append('The plan needs objective depth-2-probe, max_concurrent 2 and exactly 2 tasks that are independent: ')
  [void]$sb.Append('task id g1 with agent ' + $Agent + ' and prompt: ' + $p1 + ' ')
  [void]$sb.Append('task id g2 with agent ' + $Agent + ' and prompt: ' + $p2 + ' ')
  [void]$sb.Append('Each task done_when is: the task reports one TOOL= line per requested tool. ')
  [void]$sb.Append('After the report, output every TOOL= line reported by the grandchildren, one per line, unchanged. ')
  [void]$sb.Append('Call todowrite with the full task list before vs_start, otherwise vs_start is refused with todo_required_before_dispatch. ')
  [void]$sb.Append('Do not perform the tool calls yourself. Do not call other tools.')
  $prompt = $sb.ToString()
}

$envSet = $null
if ($NoExa) { $envSet = @{ 'OPENCODE_ENABLE_EXA' = '' } }

$tag = $Class + '-' + $stamp
$run = Invoke-OpencodeRun -AgentName $Agent -Prompt $prompt -Tag $tag -EnvSet $envSet

$parsed = Get-TranscriptObservations -File $run.OutFile
$relay = $null
$evidence = 'transcript'
if ($SpawnGrandchild) {
  $relay = Get-RelayLines -Texts $parsed.Texts -ToolNames $toolList
  $evidence = 'relayed_report'
}

$runErrorHint = $null
$toolErrors = New-Object System.Collections.ArrayList
foreach ($k in $parsed.Tools.Keys) {
  foreach ($p in @($parsed.Tools[$k])) {
    if ($p.status -eq 'error' -or $p.error) {
      $msg = $k
      if ($p.error) { $msg = $msg + ': ' + $p.error }
      if ($msg.Length -gt 160) { $msg = $msg.Substring(0, 160) }
      if (-not $toolErrors.Contains($msg)) { [void]$toolErrors.Add($msg) }
    }
  }
}
if ($toolErrors.Count -gt 0) { $runErrorHint = ($toolErrors -join ' ; ') }

$depth = 1
if ($SpawnGrandchild) { $depth = 2 }

$cells = New-Cells -Obs $parsed -ToolNames $toolList -Relay $relay -Evidence $evidence -RunErrorHint $runErrorHint -Depth $depth
$transcriptPath = $run.OutFile
if ($SpawnGrandchild) { $depth = 2 }
$envNote = $null
if ($NoExa) { $envNote = 'OPENCODE_ENABLE_EXA set to empty for the child process only; parent env restored after the run' }
$agentSource = Get-AgentSource $RootCwd $Agent
$anyCalled = @($cells | Where-Object { $_.called }).Count -gt 0
$anyNonEmpty = @($cells | Where-Object { $_.result_nonempty }).Count -gt 0

Merge-Result -ClassLabel $Class -AgentName $Agent -Depth $depth -Run $run -Cells $cells -ToolNames $toolList -TranscriptPath $transcriptPath -EnvNote $envNote -Cwd $RootCwd -AgentSource $agentSource -Called $anyCalled -ResultNonEmpty $anyNonEmpty | Out-Null

$failed = @($cells | Where-Object { -not $_.ok })
foreach ($c in $cells) {
  '{0,-9} depth={1} available={2,-5} ok={3,-5} called={4}({5}) tools=[{6}] error={7}' -f $c.group, $c.depth, $c.available, $c.ok, $c.called, $c.called_count, ($c.called_tools -join ','), $c.error
}
'cwd={0} agent_source={1}' -f $RootCwd, $agentSource
'exit_code={0} timed_out={1} transcript={2}' -f $run.ExitCode, $run.TimedOut, $transcriptPath

if ($ExpectUnavailable) {
  $anyAvailable = @($cells | Where-Object { $_.available }).Count -gt 0
  'expect_unavailable=true any_available={0}' -f $anyAvailable
  if (-not $anyAvailable -and -not $run.TimedOut) { exit 0 }
  exit 1
}

if ($failed.Count -eq 0 -and -not $run.TimedOut) { exit 0 }
exit 1
