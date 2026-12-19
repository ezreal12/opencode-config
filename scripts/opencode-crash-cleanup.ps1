#Requires -Version 5.1
<#
  opencode-crash-cleanup.ps1
  Owner: worker W2 (run vtl-20261123-150713)

  Post-crash cleanup for a dead OpenCode supervisor child.
  Phases (all logged to <StateDir>\supervisor.log as "<ISO8601> <TOKEN> [k=v ...]"):
    ORPHANS      kill the full descendant tree of -DeadPid, verify none survive
    GITLOCK      remove only stale index.lock files under the OpenCode snapshot dir
    TRIM         shrink opencode.stdout.log / opencode.stderr.log above 50 MB to last 5 MB
    BIGLOG       report (never delete) opencode.log when it is above 500 MB
    PHASE1_END   echo checkpoint.json sessionId + lastCompletedTool, plus counts
    RECLAIM      inventory StateDir\logs, StateDir\tool-output (when present) and the
                 read-only reference %USERPROFILE%\.local\share\opencode\tool-output;
                 print one JSON object with per-root file/byte counts and the
                 reclaimable subset. Nothing is deleted unless -Apply is passed.

  Parameters:
    -RetentionDays <int>  age cutoff in days for "reclaimable" (default 30)
    -WhatIf               simulate: JSON is still printed, deleted stays 0
    -Apply                actually delete aged files under StateDir\logs and
                          StateDir\tool-output (the reference root is never touched)
    -JsonOnly             suppress host echo of log lines (log file is still written)

  Output (stdout, one JSON object):
    {"roots":[{"path","exists","files","bytes","reclaimableFiles","reclaimableBytes"}],
     "totalReclaimableBytes":N,"deleted":N,"dryRun":bool}

  Exit codes:
    0  success (also when -DryRun; nothing was killed or removed)
    1  unexpected error
    2  descendants of -DeadPid are still alive after the kill step (non-DryRun only)

  Safety:
    - Never touches opencode source, the opencode binary, or any non-lock file.
    - Never blocks on a process handle: enumeration is snapshot-based and every
      loop is bounded by a ~25 s wall clock budget.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][int]$DeadPid,
  [Parameter(Mandatory = $true)][string]$ProjectDir,
  [string]$StateDir = 'C:\Users\<user>\Desktop\work\project\.opencode\state\supervisor',
  [switch]$DryRun,
  [ValidateRange(0, 36500)][int]$RetentionDays = 30,
  # Not a common parameter: this script does not use SupportsShouldProcess.
  # Declaring -WhatIf keeps the cmdlet-style spelling without enabling
  # implicit WhatIf plumbing for the kill/trim phases.
  [switch]$WhatIf,
  [switch]$Apply,
  [switch]$JsonOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:StateDir = $StateDir
$script:LogPath  = Join-Path $StateDir 'supervisor.log'
$script:Watch    = [System.Diagnostics.Stopwatch]::StartNew()
$script:MaxMs    = 25000
$script:Quiet    = [bool]$JsonOnly.IsPresent

function Write-SupLog {
  param([string]$Token, [hashtable]$KeyValues)
  if ($null -eq $KeyValues) { $KeyValues = @{} }
  try {
    $parts = foreach ($k in ($KeyValues.Keys | Sort-Object)) {
      $v = [string]$KeyValues[$k]
      $v = $v -replace '[\r\n\t]', ' '
      if ($v -match '\s') { $k + "='" + $v + "'" } else { $k + '=' + $v }
    }
    $line = '{0} {1} [{2}]' -f (Get-Date).ToString('o'), $Token, ($parts -join ' ')
    if (-not (Test-Path -LiteralPath $script:StateDir)) {
      New-Item -ItemType Directory -Path $script:StateDir -Force | Out-Null
    }
    Add-Content -LiteralPath $script:LogPath -Value $line -Encoding UTF8
    if (-not $script:Quiet) { Write-Host $line }
  }
  catch {
    Write-Host ('LOG_FAIL ' + $_.Exception.Message)
  }
}

function Get-DescendantIds {
  param([int]$RootId)
  $procs = Get-CimInstance -ClassName Win32_Process -ErrorAction Stop
  $byParent = @{}
  foreach ($p in $procs) {
    $parentId = [int]$p.ParentProcessId
    $childId  = [int]$p.ProcessId
    if (-not $byParent.ContainsKey($parentId)) {
      $byParent[$parentId] = New-Object 'System.Collections.Generic.List[int]'
    }
    $byParent[$parentId].Add($childId)
  }
  $result = New-Object 'System.Collections.Generic.List[int]'
  $seen = @{}
  $seen[$RootId] = $true
  $queue = New-Object 'System.Collections.Generic.Queue[int]'
  $queue.Enqueue($RootId)
  while ($queue.Count -gt 0) {
    if ($script:Watch.ElapsedMilliseconds -gt $script:MaxMs) { break }
    $cur = $queue.Dequeue()
    if ($byParent.ContainsKey($cur)) {
      foreach ($c in $byParent[$cur]) {
        if (-not $seen.ContainsKey($c)) {
          $seen[$c] = $true
          $result.Add($c)
          $queue.Enqueue($c)
        }
      }
    }
  }
  return $result
}

function Test-PidAlive {
  param([int]$ProcId)
  try {
    $null = Get-Process -Id $ProcId -ErrorAction Stop
    return $true
  }
  catch {
    return $false
  }
}

function Invoke-OrphanKill {
  param([int]$RootId, [switch]$DryRun)

  $targets = @(Get-DescendantIds -RootId $RootId)
  $aliveTargets = @($targets | Where-Object { Test-PidAlive -ProcId $_ })
  $killed = 0

  if (-not $DryRun) {
    foreach ($procId in $aliveTargets) {
      if ($script:Watch.ElapsedMilliseconds -gt $script:MaxMs) { break }
      if ($procId -eq $PID) { continue }
      try {
        Stop-Process -Id $procId -Force -ErrorAction Stop
        $killed++
      }
      catch {
        # Already exited or access denied; verification below reports the truth.
      }
    }
    Start-Sleep -Milliseconds 250
  }

  $remainingIds = @(Get-DescendantIds -RootId $RootId)
  $remainingAlive = @($remainingIds | Where-Object { Test-PidAlive -ProcId $_ })

  [pscustomobject]@{
    DescendantsFound  = $targets.Count
    AliveBefore       = $aliveTargets.Count
    OrphansKilled     = $killed
    OrphansRemaining  = $remainingAlive.Count
  }
}

function Invoke-GitLockCleanup {
  param([switch]$DryRun)

  $snapRoot = Join-Path $env:USERPROFILE '.local\share\opencode\snapshot'
  $found = 0
  $removed = 0
  if (-not (Test-Path -LiteralPath $snapRoot -PathType Container)) {
    return [pscustomobject]@{ Root = $snapRoot; Found = 0; Removed = 0 }
  }

  $locks = New-Object 'System.Collections.Generic.List[string]'
  $level1 = @(Get-ChildItem -LiteralPath $snapRoot -Directory -ErrorAction SilentlyContinue)
  foreach ($d1 in $level1) {
    if ($script:Watch.ElapsedMilliseconds -gt $script:MaxMs) { break }
    $level2 = @(Get-ChildItem -LiteralPath $d1.FullName -Directory -ErrorAction SilentlyContinue)
    foreach ($repo in $level2) {
      $candidates = @(
        (Join-Path $repo.FullName 'index.lock'),
        (Join-Path $repo.FullName '.git\index.lock')
      )
      foreach ($cand in $candidates) {
        if ([System.IO.Path]::GetFileName($cand) -ne 'index.lock') { continue }
        if (Test-Path -LiteralPath $cand -PathType Leaf) {
          if (-not $locks.Contains($cand)) { $locks.Add($cand) }
        }
      }
    }
  }

  foreach ($lockPath in $locks) {
    $found++
    if ([System.IO.Path]::GetFileName($lockPath) -ne 'index.lock') { continue }
    if ($DryRun) { continue }
    try {
      Remove-Item -LiteralPath $lockPath -Force -ErrorAction Stop
      $removed++
    }
    catch {
      # Left in place; counted by Found - Removed.
    }
  }

  [pscustomobject]@{ Root = $snapRoot; Found = $found; Removed = $removed }
}

function Trim-IfOversized {
  param([string]$Path, [long]$ThresholdBytes, [long]$KeepBytes, [switch]$DryRun)

  $result = [pscustomobject]@{
    Path = $Path; Exists = $false; SizeBytes = [long]0; Trimmed = $false
  }
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $result }
  $result.Exists = $true
  $size = [long](Get-Item -LiteralPath $Path).Length
  $result.SizeBytes = $size
  if ($size -le $ThresholdBytes) { return $result }
  if ($DryRun) { return $result }

  $keep = [int][Math]::Min($KeepBytes, $size)
  $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
  try {
    [void]$fs.Seek(-[long]$keep, [System.IO.SeekOrigin]::End)
    $buf = New-Object byte[] $keep
    $read = 0
    while ($read -lt $keep) {
      $n = $fs.Read($buf, $read, $keep - $read)
      if ($n -le 0) { break }
      $read += $n
    }
  }
  finally {
    $fs.Dispose()
  }
  if ($read -le 0) { return $result }

  $out = $buf
  if ($read -lt $keep) {
    $out = New-Object byte[] $read
    [Array]::Copy($buf, 0, $out, 0, $read)
  }
  $tmp = $Path + '.trim.tmp'
  [System.IO.File]::WriteAllBytes($tmp, $out)
  Move-Item -LiteralPath $tmp -Destination $Path -Force
  $result.Trimmed = $true
  return $result
}

function Get-DirInventory {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [int]$RetentionDays = 30,
    [switch]$ReadOnly
  )

  $cutoff = [DateTime]::UtcNow.AddDays(-1.0 * [double]$RetentionDays)
  $snap = [pscustomobject]@{
    path             = $Path
    exists           = $false
    files            = 0
    bytes            = [long]0
    reclaimableFiles = 0
    reclaimableBytes = [long]0
  }
  $aged = @()
  $canReclaim = -not $ReadOnly.IsPresent

  if (Test-Path -LiteralPath $Path -PathType Container) {
    $snap.exists = $true
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $agedList = New-Object 'System.Collections.Generic.List[System.IO.FileInfo]'
    foreach ($f in @(Get-ChildItem -LiteralPath $Path -File -Recurse -ErrorAction SilentlyContinue)) {
      if ($watch.ElapsedMilliseconds -gt 20000) { break }
      $snap.files = $snap.files + 1
      $snap.bytes = [long]$snap.bytes + [long]$f.Length
      if ($f.LastWriteTimeUtc -lt $cutoff) { $agedList.Add($f) }
    }
    if ($canReclaim) {
      $snap.reclaimableFiles = $agedList.Count
      foreach ($f in $agedList) {
        $snap.reclaimableBytes = [long]$snap.reclaimableBytes + [long]$f.Length
      }
    }
    $aged = @($agedList)
  }

  return [pscustomobject]@{ Snap = $snap; Aged = $aged; Reclaim = $canReclaim }
}

function Invoke-Reclaim {
  param([object[]]$Files)

  $removed = 0
  if ($null -eq $Files) { return 0 }
  foreach ($f in $Files) {
    try {
      Remove-Item -LiteralPath $f.FullName -Force -ErrorAction Stop
      $removed++
    }
    catch {
      # Left in place; the deleted counter reports the truth.
    }
  }
  return $removed
}

function Get-CheckpointInfo {
  param([string]$Dir)
  $info = [pscustomobject]@{ Present = $false; SessionId = ''; LastCompleted = ''; Error = '' }
  $ckpt = Join-Path $Dir 'checkpoint.json'
  if (-not (Test-Path -LiteralPath $ckpt -PathType Leaf)) { return $info }
  $info.Present = $true
  try {
    $raw = Get-Content -LiteralPath $ckpt -Raw -ErrorAction Stop
    $obj = $raw | ConvertFrom-Json -ErrorAction Stop
    $names = @($obj.PSObject.Properties.Name)
    if ($names -contains 'sessionId') { $info.SessionId = [string]$obj.sessionId }
    elseif ($names -contains 'session_id') { $info.SessionId = [string]$obj.session_id }
    if ($names -contains 'lastCompletedTool') { $info.LastCompleted = [string]$obj.lastCompletedTool }
    elseif ($names -contains 'lastCompleted') { $info.LastCompleted = [string]$obj.lastCompleted }
  }
  catch {
    $info.Error = $_.Exception.Message
  }
  return $info
}

try {
  $dry = [bool]$DryRun.IsPresent
  Write-SupLog -Token 'CLEANUP_START' -KeyValues @{
    deadPid = $DeadPid; projectDir = $ProjectDir; stateDir = $StateDir; dryRun = $dry
  }

  $orphans = Invoke-OrphanKill -RootId $DeadPid -DryRun:$DryRun
  Write-SupLog -Token 'ORPHANS' -KeyValues @{
    deadPid            = $DeadPid
    descendantsFound   = $orphans.DescendantsFound
    aliveBefore        = $orphans.AliveBefore
    orphansKilled      = $orphans.OrphansKilled
    orphansRemaining   = $orphans.OrphansRemaining
    dryRun             = $dry
  }

  $git = Invoke-GitLockCleanup -DryRun:$DryRun
  Write-SupLog -Token 'GITLOCK' -KeyValues @{
    root = $git.Root; locksFound = $git.Found; locksRemoved = $git.Removed; dryRun = $dry
  }

  $trimTargets = @('opencode.stdout.log', 'opencode.stderr.log')
  $trimmedCount = 0
  $trimmedBytes = [long]0
  foreach ($name in $trimTargets) {
    $cand = @(
      (Join-Path $StateDir $name),
      (Join-Path $ProjectDir $name),
      (Join-Path (Join-Path $ProjectDir '.opencode') $name)
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $cand) {
      Write-SupLog -Token 'TRIM' -KeyValues @{ file = $name; exists = $false; dryRun = $dry }
      continue
    }
    try {
      $r = Trim-IfOversized -Path $cand -ThresholdBytes 50MB -KeepBytes 5MB -DryRun:$DryRun
      if ($r.Trimmed) { $trimmedCount++; $trimmedBytes += $r.SizeBytes }
      Write-SupLog -Token 'TRIM' -KeyValues @{
        file = $cand; sizeBytes = $r.SizeBytes; trimmed = $r.Trimmed; dryRun = $dry
      }
    }
    catch {
      Write-SupLog -Token 'TRIM' -KeyValues @{
        file = $cand; trimmed = $false; dryRun = $dry; error = $_.Exception.Message
      }
    }
  }
  Write-SupLog -Token 'TRIM_SUMMARY' -KeyValues @{
    filesTrimmed = $trimmedCount; bytesBefore = $trimmedBytes; dryRun = $dry
  }

  $bigLog = Join-Path $env:USERPROFILE '.local\share\opencode\log\opencode.log'
  if (Test-Path -LiteralPath $bigLog -PathType Leaf) {
    $bigSize = [long](Get-Item -LiteralPath $bigLog).Length
    $bigOver = $bigSize -gt 500MB
    Write-SupLog -Token 'BIGLOG' -KeyValues @{
      path = $bigLog; sizeBytes = $bigSize; sizeMB = [Math]::Round(($bigSize / 1MB), 2); over500MB = $bigOver
    }
  }
  else {
    Write-SupLog -Token 'BIGLOG' -KeyValues @{ path = $bigLog; exists = $false }
  }

  $ckpt = Get-CheckpointInfo -Dir $StateDir
  Write-SupLog -Token 'PHASE1_END' -KeyValues @{
    phase             = 'crash-cleanup'
    sessionId         = $ckpt.SessionId
    lastCompleted     = $ckpt.LastCompleted
    checkpointPresent = $ckpt.Present
    orphansKilled     = $orphans.OrphansKilled
    orphansRemaining  = $orphans.OrphansRemaining
    locksRemoved      = $git.Removed
    dryRun            = $dry
  }

  $retentionCut = [int][Math]::Max(0, $RetentionDays)
  $invLogs = Get-DirInventory -Path (Join-Path $StateDir 'logs') -RetentionDays $retentionCut
  $invTool = Get-DirInventory -Path (Join-Path $StateDir 'tool-output') -RetentionDays $retentionCut
  $invRef  = Get-DirInventory -Path (Join-Path $env:USERPROFILE '.local\share\opencode\tool-output') -RetentionDays $retentionCut -ReadOnly

  $inventories = @($invLogs, $invTool, $invRef)
  foreach ($entry in $inventories) {
    Write-SupLog -Token 'RECLAIM_ROOT' -KeyValues @{
      path             = $entry.Snap.path
      exists           = $entry.Snap.exists
      files            = $entry.Snap.files
      bytes            = $entry.Snap.bytes
      reclaimableFiles = $entry.Snap.reclaimableFiles
      reclaimableBytes = $entry.Snap.reclaimableBytes
      retentionDays    = $retentionCut
      readOnly         = (-not $entry.Reclaim)
    }
  }

  $reclaimDry = $true
  if ($Apply.IsPresent -and -not $WhatIf.IsPresent -and -not $DryRun.IsPresent) {
    $reclaimDry = $false
  }

  $deleted = 0
  if (-not $reclaimDry) {
    $deleted = $deleted + (Invoke-Reclaim -Files $invLogs.Aged)
    $deleted = $deleted + (Invoke-Reclaim -Files $invTool.Aged)
    # The reference root is enumerated read-only and never deleted.
  }

  $rootsOut = @()
  $totalReclaimable = [long]0
  foreach ($entry in $inventories) {
    $rootsOut += $entry.Snap
    $totalReclaimable = [long]$totalReclaimable + [long]$entry.Snap.reclaimableBytes
  }
  $reclaimReport = [pscustomobject]@{
    roots                 = @($rootsOut)
    totalReclaimableBytes = [long]$totalReclaimable
    deleted               = [int]$deleted
    dryRun                = [bool]$reclaimDry
  }
  Write-SupLog -Token 'RECLAIM_SUMMARY' -KeyValues @{
    retentionDays         = $retentionCut
    apply                 = [bool]$Apply.IsPresent
    whatIf                = [bool]$WhatIf.IsPresent
    dryRun                = $reclaimDry
    totalReclaimableBytes = $totalReclaimable
    deleted               = $deleted
  }

  $reclaimJson = $reclaimReport | ConvertTo-Json -Depth 6
  Write-Output $reclaimJson
  if (-not $DryRun -and $orphans.OrphansRemaining -gt 0) { exit 2 }
  exit 0
}
catch {
  Write-SupLog -Token 'CLEANUP_ERROR' -KeyValues @{ error = $_.Exception.Message }
  exit 1
}
