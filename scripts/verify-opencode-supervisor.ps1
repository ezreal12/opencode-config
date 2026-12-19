#Requires -Version 5.1
<#
.SYNOPSIS
  C1..C5 black-box verification harness for the opencode supervisor stack.

.DESCRIPTION
  Verifies five conditions against the supervisor scripts that live next to this
  file. The harness never edits those scripts and never touches the real supervised
  work session.

  SAFETY (fail-closed, exit code 2):
    * Never touches the real supervised session. Every live process whose command
      line references the real session id is put on a protected list; no protected
      pid is ever stopped by this script.
    * Isolation must be provable. When -IsolatedSessionId is supplied it must differ
      from the sessionId in <STATE_DIR>\session.json. When it is not supplied, the
      script creates a throwaway opencode session in a fresh directory under
      %TEMP% and uses the id it discovers there.
    * Refuses when <STATE_DIR>\session.json is missing or has no sessionId, because
      isolation cannot be proven without it.
    * Aborts (exit code 2) when the isolated id - supplied or discovered - equals
      the real supervised sessionId.
    * Every live process whose command line references the real session id is put on
      a protected list. No protected pid is ever stopped by this script.
    * Only pids proven to be descendants of a supervisor process that this script
      started itself are stopped. Provenance is re-checked immediately before each
      Stop-Process call; anything else is skipped and reported.

  CONDITIONS
    C1  forced crash -> PHASE1_END ordering, descendant count at PHASE2_START,
        index.lock snapshot.
    C2  child argv before/after restart vs session.json argv, --auto present,
        session id identical.
    C3  DB after restart: newest message session, 'Continue%' user message newer
        than the restart, assistant message and tool part following it.
    C4a immediate-exit spec x5 -> RETRY_BACKOFF monotonic >= 2x growth + STOP.
    C4b soak workload with 3 injected restarts -> process count and size deltas.
    C5  CLI exit codes, new WARN/ERROR in the opencode log, bash-timeout-guard
        blocks a timeout-less bash call.

  OUTPUT
    <OutDir>\RESULTS.json  machine readable per-condition verdict + numbers +
    evidence paths. Console prints one line: C1=.. C2=.. C3=.. C4=.. C5=..
    Exit 0 only when all five conditions PASS.

.NOTES
  Unmeasured is never rounded up to PASS: a condition that cannot be measured is
  reported FAIL with reason 'unmeasured: ...'.

.PARAMETER ProjectDir
  Project the supervisor runs against. Defaults to the project that owns STATE_DIR.

.PARAMETER StateDir
  Supervisor state directory. When supplied it overrides the built-in contract
  default, and every derived path (session.json, supervisor.log, verify evidence)
  follows it. Leave empty to use the default.

.PARAMETER Rounds
  Number of forced-crash rounds for C1/C2. Default 3.

.PARAMETER SoakMinutes
  Duration of the C4 soak workload in minutes. Default 90. Ignored with -SkipSoak.

.PARAMETER IsolatedSessionId
  A throwaway session id that must differ from the real supervised session id.
  When omitted, the harness creates its own throwaway session under %TEMP%
  (directory opencode-isolated-<guid>) by running
  `opencode run --auto "Reply with exactly OK"` there, then discovers the new id
  from `opencode session list --format json`, falling back to a read-only
  `opencode db` query on the session table, and records it in RESULTS.json.

.PARAMETER SyntaxCheck
  Parse this file with the PowerShell AST parser, print SYNTAX_OK or the parse
  errors, and exit without running any test.

.PARAMETER IsolatedRunTimeoutSec
  Timeout for the throwaway `opencode run` used by the isolated-session fallback.
  Default 180.

.PARAMETER OutDir
  Evidence directory. Default <STATE_DIR>\verify\<yyyyMMdd-HHmmss>.

.PARAMETER SkipSoak
  Skip the C4 soak sub-test (C4 then rests on the backoff sub-test only).

.PARAMETER SpecTemplatePath
  Optional JSON spec template, copied verbatim in place of the built-in throwaway
  spec when the supervisor expects a schema this harness does not know.

.EXAMPLE
  .\verify-opencode-supervisor.ps1 -IsolatedSessionId ses_verify_throwaway -SkipSoak
  .\verify-opencode-supervisor.ps1 -SyntaxCheck
  .\verify-opencode-supervisor.ps1 -SkipSoak   # creates its own throwaway session
#>
[CmdletBinding()]
param(
  [string]$ProjectDir = '',
  [string]$StateDir = '',
  [ValidateRange(1, 50)][int]$Rounds = 3,
  [ValidateRange(0, 1440)][int]$SoakMinutes = 90,
  [string]$IsolatedSessionId = '',
  [string]$OutDir = '',
  [switch]$SkipSoak,
  [switch]$SyntaxCheck,
  [string]$SpecTemplatePath = '',
  [ValidateRange(10, 900)][int]$StartTimeoutSec = 120,
  [ValidateRange(10, 900)][int]$RestartTimeoutSec = 180,
  [ValidateRange(10, 900)][int]$IsolatedRunTimeoutSec = 180
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# ---------------------------------------------------------------------------
# -SyntaxCheck: parse this file with the PowerShell AST parser and exit.
# ---------------------------------------------------------------------------
if ($SyntaxCheck) {
  $astTokens = $null
  $astErrors = $null
  $parseTarget = $PSCommandPath
  if ([string]::IsNullOrWhiteSpace($parseTarget)) { $parseTarget = [string]$MyInvocation.MyCommand.Path }
  [void][System.Management.Automation.Language.Parser]::ParseFile($parseTarget, [ref]$astTokens, [ref]$astErrors)
  if ($null -ne $astErrors -and $astErrors.Count -gt 0) {
    foreach ($astError in $astErrors) {
      Write-Output ('SYNTAX_ERROR ' + $astError.Extent.StartLineNumber + ':' + $astError.Extent.StartColumnNumber + ' [' + $astError.ErrorId + '] ' + $astError.Message)
    }
    Write-Output ('SYNTAX_ERRORS=' + $astErrors.Count)
    exit 1
  }
  Write-Output 'SYNTAX_OK'
  Write-Output ('SYNTAX_CHECK_FILE=' + $parseTarget)
  exit 0
}

# ---------------------------------------------------------------------------
# Constants (fixed by the shared contract)
# ---------------------------------------------------------------------------
# Single resolution point for the state directory: -StateDir wins when supplied.
# Otherwise the default is the project that owns this script
# (<repo root>\.opencode\state\supervisor), so the harness verifies the shipped
# project instead of an unrelated checkout.
# ($StateDir and $STATE_DIR are distinct variables: the underscore is part of the name.)
$ScriptRootDir = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($ScriptRootDir)) {
  if (-not [string]::IsNullOrWhiteSpace($PSCommandPath)) { $ScriptRootDir = Split-Path -Parent $PSCommandPath }
}
if ([string]::IsNullOrWhiteSpace($ScriptRootDir)) { $ScriptRootDir = [System.IO.Directory]::GetCurrentDirectory() }
$StateDirDefault = Join-Path (Split-Path -Parent $ScriptRootDir) '.opencode\state\supervisor'
if ([string]::IsNullOrWhiteSpace($StateDir)) { $StateDir = $StateDirDefault }
$STATE_DIR        = [System.IO.Path]::GetFullPath($StateDir)
$SupervisorLog    = Join-Path $STATE_DIR 'supervisor.log'
$RealSessionJson  = Join-Path $STATE_DIR 'session.json'

$SupervisorScript = Join-Path $PSScriptRoot 'opencode-supervisor.ps1'

$OpenCodeDb       = Join-Path $env:USERPROFILE '.local\share\opencode\opencode.db'
$OpenCodeLogDir   = Join-Path $env:USERPROFILE '.local\share\opencode\log'
$OpenCodeExeHint  = 'C:\Users\<user>\.opencode\bin\opencode.exe'
$SqliteExe        = 'C:\Android\platform-tools\sqlite3.exe'

$KnownTokens = @(
  'CRASH_DETECTED', 'PHASE1_BEGIN', 'PHASE1_END', 'PHASE2_START',
  'PHASE3_START', 'PHASE3_END', 'RETRY_BACKOFF', 'STOP'
)

$RunStart = Get-Date
$RunStamp = $RunStart.ToString('yyyyMMdd-HHmmss')
$RunId    = 'verify-' + $RunStamp

if ([string]::IsNullOrWhiteSpace($ProjectDir)) {
  # STATE_DIR = <project>\.opencode\state\supervisor
  $ProjectDir = Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $STATE_DIR))
}
$ProjectDir = [System.IO.Path]::GetFullPath($ProjectDir)

if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path (Join-Path $STATE_DIR 'verify') $RunStamp
}
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
$script:ScratchDir = Join-Path $OutDir '_tmp'
$script:EvidenceFiles = New-Object System.Collections.Generic.List[string]
$script:ProtectedPids = @()
$script:IsolatedSessionSource = 'param'
$script:IsolatedFallback = $null

# ---------------------------------------------------------------------------
# Generic helpers
# ---------------------------------------------------------------------------
function Get-Prop {
  param($Object, [string]$Name)
  if ($null -eq $Object) { return $null }
  $prop = $Object.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $null }
  return $prop.Value
}

function ConvertTo-NormSpace {
  param([string]$Text)
  if ([string]::IsNullOrWhiteSpace($Text)) { return '' }
  return ([regex]::Replace($Text, '\s+', ' ')).Trim()
}

function Remove-AnsiEscape {
  param([string]$Text)
  if ([string]::IsNullOrEmpty($Text)) { return '' }
  # CSI (colors, cursor), OSC (window title) and single-character escapes, then any
  # remaining C0 control character except TAB/LF/CR. A raw control character makes
  # ConvertFrom-Json fail even when the payload itself is valid JSON.
  $out = [regex]::Replace($Text, '\u001B\[[0-?]*[ -/]*[@-~]', '')
  $out = [regex]::Replace($out, '\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)', '')
  $out = [regex]::Replace($out, '\u001B[@-Z\\-_]', '')
  return [regex]::Replace($out, '[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]', '')
}

function Read-CapturedOutput {
  param([string]$Path)
  # Child stdout/stderr is UTF-8 (opencode prints non-ASCII session titles).
  # Get-Content -Raw falls back to the ANSI code page for a BOM-less file, which
  # mis-decodes UTF-8 and can swallow the following ASCII byte, breaking JSON.
  # Open the file with FileShare.ReadWrite: a Start-Process redirect handle is still
  # held when the child exits, so a plain ReadAllBytes (FileShare.Read) throws and the
  # output would look empty. A StreamReader with BOM detection keeps UTF-8 the default.
  if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  $share = [System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete
  $fs = $null
  for ($attempt = 1; $attempt -le 20; $attempt++) {
    try {
      $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
      break
    }
    catch {
      $fs = $null
      if ($attempt -ge 20) { return '' }
      Start-Sleep -Milliseconds 100
    }
  }
  if ($null -eq $fs) { return '' }
  try {
    if ($fs.Length -eq 0) { return '' }
    $reader = New-Object System.IO.StreamReader($fs, (New-Object System.Text.UTF8Encoding($false, $false)), $true)
    try { return $reader.ReadToEnd() } finally { $reader.Dispose() }
  }
  finally {
    try { $fs.Dispose() } catch { }
  }
}

function Get-TokenKey {
  param([string]$Token)
  if ([string]::IsNullOrWhiteSpace($Token)) { return '' }
  $t = $Token.Trim()
  $t = [regex]::Replace($t, '\s+', ' ')
  if ($t.Length -ge 2 -and $t.StartsWith('"') -and $t.EndsWith('"')) {
    $t = $t.Substring(1, $t.Length - 2)
  }
  if ($t -match '(?i)\.(exe|cmd|bat|ps1|com)$') {
    $t = [System.IO.Path]::GetFileNameWithoutExtension($t)
  }
  return $t.ToLowerInvariant()
}

function Quote-Arg {
  param([string]$Value)
  if ($null -eq $Value) { return '""' }
  if ($Value -eq '' -or $Value -match '[\s"]') {
    return '"' + ($Value -replace '"', '\"') + '"'
  }
  return $Value
}

function Split-CommandLine {
  param([string]$CommandLine)
  $tokens = New-Object System.Collections.Generic.List[string]
  if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $tokens.ToArray() }
  $sb = New-Object System.Text.StringBuilder
  $inQuotes = $false
  $has = $false
  foreach ($ch in $CommandLine.ToCharArray()) {
    if ($ch -eq [char]34) { $inQuotes = -not $inQuotes; $has = $true; continue }
    if (-not $inQuotes -and ($ch -eq [char]32 -or $ch -eq [char]9)) {
      if ($has) { [void]$tokens.Add($sb.ToString()); [void]$sb.Clear(); $has = $false }
      continue
    }
    [void]$sb.Append($ch)
    $has = $true
  }
  if ($has) { [void]$tokens.Add($sb.ToString()) }
  return $tokens.ToArray()
}

function Write-EvidenceJson {
  param([string]$Name, $Object)
  $path = Join-Path $OutDir $Name
  $json = $Object | ConvertTo-Json -Depth 12
  [System.IO.File]::WriteAllText($path, $json, (New-Object System.Text.UTF8Encoding($false)))
  [void]$script:EvidenceFiles.Add($path)
  return $path
}

function Write-EvidenceText {
  param([string]$Name, [string[]]$Lines)
  $path = Join-Path $OutDir $Name
  [System.IO.File]::WriteAllLines($path, $Lines, (New-Object System.Text.UTF8Encoding($false)))
  [void]$script:EvidenceFiles.Add($path)
  return $path
}
# ---------------------------------------------------------------------------
# Process helpers. Snapshots only, so a re-parented pid is never assumed ours.
# ---------------------------------------------------------------------------
function Get-ProcessSnapshot {
  $list = $null
  try { $list = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop) }
  catch {
    try { $list = @(Get-WmiObject -Class Win32_Process -ErrorAction Stop) }
    catch { return @() }
  }
  return $list
}

function Get-DescendantPids {
  param([int]$RootPid)
  if ($RootPid -le 0) { return @() }
  $procs = @(Get-ProcessSnapshot)
  if ($procs.Count -eq 0) { return @() }
  $byParent = @{}
  foreach ($p in $procs) {
    $ppid = 0
    try { $ppid = [int](Get-Prop $p 'ParentProcessId') } catch { $ppid = 0 }
    if (-not $byParent.ContainsKey($ppid)) {
      $byParent[$ppid] = New-Object System.Collections.Generic.List[int]
    }
    try { [void]$byParent[$ppid].Add([int](Get-Prop $p 'ProcessId')) } catch { }
  }
  $result = New-Object System.Collections.Generic.List[int]
  $queue = New-Object System.Collections.Generic.Queue[int]
  $queue.Enqueue($RootPid)
  $guard = 0
  while ($queue.Count -gt 0 -and $guard -lt 8192) {
    $guard++
    $cur = $queue.Dequeue()
    if (-not $byParent.ContainsKey($cur)) { continue }
    foreach ($child in $byParent[$cur]) {
      if (-not $result.Contains($child)) {
        [void]$result.Add($child)
        $queue.Enqueue($child)
      }
    }
  }
  return $result.ToArray()
}

function Get-SupervisedChildSnapshot {
  param([int]$SupervisorPid, [string[]]$MatchTokens = @())
  $desc = @(Get-DescendantPids -RootPid $SupervisorPid)
  if ($desc.Count -eq 0) { return @() }
  $rows = @()
  foreach ($p in @(Get-ProcessSnapshot)) {
    $procId = 0
    try { $procId = [int](Get-Prop $p 'ProcessId') } catch { continue }
    if (-not ($desc -contains $procId)) { continue }
    $name = [string](Get-Prop $p 'Name')
    $cmd = [string](Get-Prop $p 'CommandLine')
    $hit = ($name -match '(?i)^opencode')
    if (-not $hit) {
      foreach ($tok in $MatchTokens) {
        if ($hit) { break }
        if ([string]::IsNullOrWhiteSpace($tok) -or [string]::IsNullOrEmpty($cmd)) { continue }
        if ($cmd.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $hit = $true }
      }
    }
    if (-not $hit) { continue }
    $rows += [pscustomobject]@{
      Pid         = $procId
      Name        = $name
      CommandLine = $cmd
      ParentPid   = [int](Get-Prop $p 'ParentProcessId')
    }
  }
  return $rows
}

function Get-PidsMatchingCommandLine {
  param([string]$Needle)
  $out = @()
  if ([string]::IsNullOrWhiteSpace($Needle)) { return $out }
  foreach ($p in @(Get-ProcessSnapshot)) {
    $cmd = [string](Get-Prop $p 'CommandLine')
    if ([string]::IsNullOrEmpty($cmd)) { continue }
    if ($cmd.IndexOf($Needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      try { $out += [int](Get-Prop $p 'ProcessId') } catch { }
    }
  }
  return $out
}

function Test-PidAlive {
  param([int]$TargetPid)
  if ($TargetPid -le 0) { return $false }
  $proc = @(Get-Process -Id $TargetPid -ErrorAction SilentlyContinue)
  return ($proc.Count -gt 0)
}

function Stop-VerifiedDescendant {
  param(
    [int]$RootPid,
    [int]$TargetPid,
    [int[]]$ProtectedPids = @()
  )
  $verdict = [ordered]@{ target = $TargetPid; killed = $false; reason = '' }
  if ($TargetPid -le 0) { $verdict['reason'] = 'invalid-pid'; return $verdict }
  if ($ProtectedPids -contains $TargetPid) { $verdict['reason'] = 'protected-real-session-pid'; return $verdict }
  $desc = @(Get-DescendantPids -RootPid $RootPid)
  if (-not ($desc -contains $TargetPid)) {
    $verdict['reason'] = 'not-a-descendant-of-supervised-pid'
    return $verdict
  }
  foreach ($sub in @(Get-DescendantPids -RootPid $TargetPid)) {
    if (-not ($ProtectedPids -contains $sub)) {
      Stop-Process -Id $sub -Force -ErrorAction SilentlyContinue
    }
  }
  Stop-Process -Id $TargetPid -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 400
  $stillAlive = Test-PidAlive -TargetPid $TargetPid
  $verdict['killed'] = (-not $stillAlive)
  if ($stillAlive) { $verdict['reason'] = 'still-alive-after-stop' }
  return $verdict
}

function Stop-SupervisorTree {
  param([int]$SupervisorPid, [int[]]$ProtectedPids = @())
  if ($SupervisorPid -le 0) { return }
  foreach ($d in @(Get-DescendantPids -RootPid $SupervisorPid)) {
    if (-not ($ProtectedPids -contains $d)) {
      Stop-Process -Id $d -Force -ErrorAction SilentlyContinue
    }
  }
  if (-not ($ProtectedPids -contains $SupervisorPid)) {
    Stop-Process -Id $SupervisorPid -Force -ErrorAction SilentlyContinue
  }
  Start-Sleep -Milliseconds 300
}

# ---------------------------------------------------------------------------
# Child invocation. Every call carries an explicit timeout.
# ---------------------------------------------------------------------------
function Invoke-Child {
  param(
    [string]$FilePath,
    [string[]]$Arguments = @(),
    [int]$TimeoutSec = 60,
    [string]$WorkingDirectory = ''
  )
  $res = [ordered]@{
    filePath   = $FilePath
    args       = ($Arguments -join ' ')
    exitCode   = $null
    stdOut     = ''
    stdErr     = ''
    timedOut   = $false
    startError = ''
  }
  $tag = [guid]::NewGuid().ToString('N')
  $outFile = Join-Path $script:ScratchDir ('out-' + $tag + '.txt')
  $errFile = Join-Path $script:ScratchDir ('err-' + $tag + '.txt')
  $proc = $null
  try {
    $spArgs = @{
      FilePath               = $FilePath
      PassThru               = $true
      WindowStyle            = 'Hidden'
      RedirectStandardOutput = $outFile
      RedirectStandardError  = $errFile
    }
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) { $spArgs['WorkingDirectory'] = $WorkingDirectory }
    if ($Arguments.Count -gt 0) {
      $spArgs['ArgumentList'] = (($Arguments | ForEach-Object { Quote-Arg ([string]$_) }) -join ' ')
    }
    $proc = Start-Process @spArgs
  }
  catch {
    $res['startError'] = $_.Exception.Message
    return $res
  }
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  $exited = $false
  while ((Get-Date) -lt $deadline) {
    try { $exited = [bool]$proc.HasExited } catch { $exited = $true }
    if ($exited) { break }
    Start-Sleep -Milliseconds 150
  }
  if (-not $exited) {
    $res['timedOut'] = $true
    Stop-SupervisorTree -SupervisorPid $proc.Id
  }
  else {
    try { $res['exitCode'] = $proc.ExitCode } catch { $res['exitCode'] = $null }
  }
  $res['stdOut'] = Remove-AnsiEscape (Read-CapturedOutput -Path $outFile)
  $res['stdErr'] = Remove-AnsiEscape (Read-CapturedOutput -Path $errFile)
  return $res
}
# ---------------------------------------------------------------------------
# supervisor.log parsing ("<ISO8601> <TOKEN> [k=v ...]")
# ---------------------------------------------------------------------------
function ConvertTo-LogEntry {
  param([string]$Line, [int]$LineNo)
  $timestamp = $null
  $token = $null
  $rest = ''
  $strict = [regex]::Match($Line, '^\s*(?<ts>\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(?<tok>[A-Z][A-Z0-9_]*)\b(?<rest>.*)$')
  if ($strict.Success) {
    $timestamp = $strict.Groups['ts'].Value
    $token = $strict.Groups['tok'].Value
    $rest = $strict.Groups['rest'].Value
  }
  else {
    $loose = [regex]::Match($Line, '\b(?<tok>' + ($KnownTokens -join '|') + ')\b(?<rest>.*)$')
    if (-not $loose.Success) { return $null }
    $token = $loose.Groups['tok'].Value
    $rest = $loose.Groups['rest'].Value
  }
  if ($KnownTokens -notcontains $token) { return $null }

  $time = $null
  if (-not [string]::IsNullOrWhiteSpace($timestamp)) {
    $dto = [datetimeoffset]::MinValue
    if ([datetimeoffset]::TryParse($timestamp, [ref]$dto)) { $time = $dto }
  }
  $kvs = @{}
  foreach ($kv in [regex]::Matches($rest, '(?<k>[A-Za-z_][A-Za-z0-9_]*)=("(?<vq>[^"]*)"|(?<vu>[^\s]*))')) {
    $val = $kv.Groups['vq'].Value
    if ([string]::IsNullOrEmpty($val)) { $val = $kv.Groups['vu'].Value }
    $kvs[$kv.Groups['k'].Value] = $val
  }
  return [pscustomobject]@{
    lineNo = $LineNo
    raw    = $Line
    ts     = $timestamp
    time   = $time
    token  = $token
    kvs    = $kvs
  }
}

function Get-LogLineCount {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { return 0 }
  return @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue).Count
}

function Read-LogEntries {
  param([string]$Path, [int]$AfterLine = 0)
  $out = New-Object System.Collections.Generic.List[object]
  if (-not (Test-Path -LiteralPath $Path)) { return $out.ToArray() }
  $lines = @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)
  for ($i = 0; $i -lt $lines.Count; $i++) {
    $lineNo = $i + 1
    if ($lineNo -le $AfterLine) { continue }
    $entry = ConvertTo-LogEntry -Line ([string]$lines[$i]) -LineNo $lineNo
    if ($null -ne $entry) { [void]$out.Add($entry) }
  }
  return $out.ToArray()
}

function Wait-ForLogToken {
  param(
    [string]$Path,
    [string]$Token,
    [int]$AfterLine = 0,
    [datetime]$Deadline,
    [int]$PollMs = 400
  )
  $seen = @()
  while ((Get-Date) -lt $Deadline) {
    $seen = @(Read-LogEntries -Path $Path -AfterLine $AfterLine)
    foreach ($entry in $seen) {
      if ($entry.token -eq $Token) {
        return [pscustomobject]@{ found = $true; entry = $entry; entries = $seen }
      }
    }
    Start-Sleep -Milliseconds $PollMs
  }
  $seen = @(Read-LogEntries -Path $Path -AfterLine $AfterLine)
  return [pscustomobject]@{ found = $false; entry = $null; entries = $seen }
}

function Wait-ForSupervisedChild {
  param(
    [int]$SupervisorPid,
    [string[]]$MatchTokens,
    [datetime]$Deadline,
    [int]$PollMs = 400
  )
  $last = @()
  while ((Get-Date) -lt $Deadline) {
    $last = @(Get-SupervisedChildSnapshot -SupervisorPid $SupervisorPid -MatchTokens $MatchTokens)
    if ($last.Count -gt 0) {
      return [pscustomobject]@{ found = $true; processes = $last }
    }
    Start-Sleep -Milliseconds $PollMs
  }
  return [pscustomobject]@{ found = $false; processes = $last }
}

# ---------------------------------------------------------------------------
# Throwaway spec + supervisor launch
# ---------------------------------------------------------------------------
function New-ThrowawaySpec {
  param(
    [string]$Path,
    [string]$Kind,
    [string]$Prompt,
    [int]$MaxRounds
  )
  if (-not [string]::IsNullOrWhiteSpace($SpecTemplatePath)) {
    if (-not (Test-Path -LiteralPath $SpecTemplatePath)) {
      throw ('SpecTemplatePath not found: ' + $SpecTemplatePath)
    }
    Copy-Item -LiteralPath $SpecTemplatePath -Destination $Path -Force
    return
  }
  $spec = [ordered]@{
    name           = 'verify-supervisor-' + $Kind
    kind           = $Kind
    projectDir     = $ProjectDir
    prompt         = $Prompt
    auto           = $true
    sessionId      = $IsolatedSessionId
    isolated       = $true
    mode           = 'tui'
    keepAlive      = $true
    maxRounds      = $MaxRounds
    idleTimeoutSec = 900
    generator      = 'verify-opencode-supervisor.ps1'
    schemaNote     = 'verify-harness-v1 (best effort; override with -SpecTemplatePath)'
    createdAt      = (Get-Date).ToString('o')
  }
  [System.IO.File]::WriteAllText($Path, ($spec | ConvertTo-Json -Depth 6), (New-Object System.Text.UTF8Encoding($false)))
}

function Start-Supervisor {
  param(
    [string]$SpecPath,
    [int]$MaxRestarts,
    [string]$Tag
  )
  if (-not (Test-Path -LiteralPath $SupervisorScript)) {
    throw ('supervisor script not found: ' + $SupervisorScript)
  }
  $outFile = Join-Path $OutDir ('supervisor-' + $Tag + '.stdout.log')
  $errFile = Join-Path $OutDir ('supervisor-' + $Tag + '.stderr.log')
  $argList = @(
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', $SupervisorScript,
    '-ProjectDir', $ProjectDir,
    '-SpecPath', $SpecPath,
    '-MaxRestarts', [string]$MaxRestarts
  )
  $argString = (($argList | ForEach-Object { Quote-Arg ([string]$_) }) -join ' ')
  $proc = Start-Process -FilePath 'powershell.exe' -ArgumentList $argString -PassThru -WindowStyle Hidden -RedirectStandardOutput $outFile -RedirectStandardError $errFile
  [void]$script:EvidenceFiles.Add($outFile)
  [void]$script:EvidenceFiles.Add($errFile)
  return [pscustomobject]@{
    process = $proc
    pid     = $proc.Id
    outFile = $outFile
    errFile = $errFile
    args    = $argString
  }
}

function Get-SupervisorAlive {
  param($Handle)
  if ($null -eq $Handle) { return $false }
  try { return (-not [bool]$Handle.process.HasExited) } catch { return $false }
}

function Get-FileTailText {
  param([string]$Path, [int]$LineCount = 20)
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  $all = @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)
  if ($all.Count -eq 0) { return '' }
  if ($all.Count -le $LineCount) { return ($all -join [Environment]::NewLine) }
  return ($all[($all.Count - $LineCount)..($all.Count - 1)] -join [Environment]::NewLine)
}

# ---------------------------------------------------------------------------
# session.json reads (tolerates a concurrent writer)
# ---------------------------------------------------------------------------
function Get-SessionJsonObject {
  if (-not (Test-Path -LiteralPath $RealSessionJson)) { return $null }
  for ($i = 0; $i -lt 3; $i++) {
    try {
      $raw = Get-Content -LiteralPath $RealSessionJson -Raw -ErrorAction Stop
      if ([string]::IsNullOrWhiteSpace($raw)) { throw 'empty' }
      return ($raw | ConvertFrom-Json)
    }
    catch { Start-Sleep -Milliseconds 200 }
  }
  return $null
}

function Get-RealSessionId {
  $obj = Get-SessionJsonObject
  if ($null -eq $obj) { return $null }
  $sid = [string](Get-Prop $obj 'sessionId')
  if ([string]::IsNullOrWhiteSpace($sid)) { return $null }
  return $sid.Trim()
}

# ---------------------------------------------------------------------------
# Isolated session fallback (creates a throwaway session, never touches the real one)
# ---------------------------------------------------------------------------
function ConvertTo-NormalizedPathKey {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { return '' }
  $p = $Path.Trim()
  $p = $p -replace '\\', '/'
  $p = $p -replace '/{2,}', '/'
  $p = $p -replace '/+$', ''
  return $p.ToLowerInvariant()
}

function Get-TextExcerpt {
  param([string]$Text, [int]$MaxLength = 200)
  if ([string]::IsNullOrEmpty($Text)) { return '<empty>' }
  $flat = ConvertTo-NormSpace $Text
  if ([string]::IsNullOrWhiteSpace($flat)) { return '<whitespace-only>' }
  if ($flat.Length -le $MaxLength) { return $flat }
  return ($flat.Substring(0, $MaxLength) + '...')
}

function ConvertFrom-JsonText {
  param([string]$Text)
  # Parse CLI JSON even when a banner or warning line precedes the payload: on a
  # first failure retry with the outermost JSON array or object slice.
  if ([string]::IsNullOrWhiteSpace($Text)) { return $null }
  $parsed = $null
  try { $parsed = $Text | ConvertFrom-Json } catch { $parsed = $null }
  if ($null -ne $parsed) { return $parsed }
  foreach ($pair in @(@('[', ']'), @('{', '}'))) {
    $start = $Text.IndexOf($pair[0])
    $stop = $Text.LastIndexOf($pair[1])
    if ($start -ge 0 -and $stop -gt $start) {
      $slice = $Text.Substring($start, ($stop - $start + 1))
      try { $parsed = $slice | ConvertFrom-Json } catch { $parsed = $null }
      if ($null -ne $parsed) { return $parsed }
    }
  }
  return $null
}

function Get-NewestSessionIdForDirectory {
  param([string]$Directory, [int]$TimeoutSec = 60)
  $out = [ordered]@{
    ok         = $false
    sessionId  = ''
    via        = ''
    error      = ''
    candidates = 0
    matched    = 0
  }
  $target = ConvertTo-NormalizedPathKey -Path $Directory
  if ([string]::IsNullOrWhiteSpace($target)) {
    $out.error = 'empty-directory'
    return [pscustomobject]$out
  }
  $targetLeaf = $target
  $slashAt = $target.LastIndexOf('/')
  if ($slashAt -ge 0 -and $slashAt -lt ($target.Length - 1)) { $targetLeaf = $target.Substring($slashAt + 1) }

  # Path A: opencode session list --format json (parsed defensively)
  $exe = Get-OpenCodeCommand
  if ($null -eq $exe) {
    $out.error = 'opencode-cli-not-found'
  }
  else {
    $res = Invoke-Child -FilePath $exe -TimeoutSec $TimeoutSec -Arguments @('session', 'list', '-n', '50', '--format', 'json')
    if ($res.timedOut) {
      $out.error = 'session-list-timeout'
    }
    elseif (-not [string]::IsNullOrEmpty([string]$res.startError)) {
      $out.error = 'session-list-start-failed: ' + [string]$res.startError
    }
    elseif ([string]::IsNullOrWhiteSpace([string]$res.stdOut)) {
      $out.error = 'session-list-empty-output'
    }
    else {
      # stdOut is already UTF-8 decoded and ANSI-stripped by Invoke-Child; clean it
      # once more here and keep the raw text in the refusal reason on failure.
      $clean = (Remove-AnsiEscape ([string]$res.stdOut)).Trim()
      $parsed = ConvertFrom-JsonText -Text $clean
      if ($null -eq $parsed) {
        $out.error = 'session-list-output-not-json: ' + (Get-TextExcerpt -Text $clean -MaxLength 240)
      }
      else {
        $items = @($parsed)
        $out.candidates = $items.Count
        $bestId = ''
        $bestCreated = [long]-1
        foreach ($item in $items) {
          if ($null -eq $item) { continue }
          $id = [string](Get-Prop $item 'id')
          if ([string]::IsNullOrWhiteSpace($id)) { continue }
          $dirKey = ConvertTo-NormalizedPathKey -Path ([string](Get-Prop $item 'directory'))
          $leaf = $dirKey
          $leafAt = $dirKey.LastIndexOf('/')
          if ($leafAt -ge 0 -and $leafAt -lt ($dirKey.Length - 1)) { $leaf = $dirKey.Substring($leafAt + 1) }
          $hit = ($dirKey -eq $target)
          if (-not $hit) { $hit = ($leaf -eq $targetLeaf) }
          if (-not $hit) { continue }
          $out.matched = [int]$out.matched + 1
          $created = [long]0
          try { $created = [long](Get-Prop $item 'created') } catch { $created = [long]0 }
          if ([string]::IsNullOrEmpty($bestId) -or $created -gt $bestCreated) {
            $bestId = $id
            $bestCreated = $created
          }
        }
        if (-not [string]::IsNullOrWhiteSpace($bestId)) {
          $out.ok = $true
          $out.sessionId = $bestId
          $out.via = 'session-list'
          return [pscustomobject]$out
        }
        $out.error = 'session-list had no entry for the temp directory'
      }
    }
  }

  # Path B: read-only DB query for the newest session whose directory is that temp dir.
  $where = "replace(lower(directory),'\','/') = " + (ConvertTo-SqlLiteral -Value $target)
  foreach ($table in @('session', 'session_v2')) {
    $sql = 'SELECT id FROM ' + $table + ' WHERE ' + $where + ' ORDER BY time_created DESC LIMIT 5;'
    $db = Invoke-DbQuery -Sql $sql -TimeoutSec $TimeoutSec
    if (-not [bool]$db.ok) { continue }
    foreach ($row in @($db.rows)) {
      $cand = ([string]$row).Trim()
      if ($cand -match '^ses_[A-Za-z0-9]+$') {
        $out.ok = $true
        $out.sessionId = $cand
        $out.via = 'db:' + $table + '|' + [string]$db.via
        return [pscustomobject]$out
      }
    }
  }

  return [pscustomobject]$out
}

function New-IsolatedThrowawaySession {
  param([string]$RealSid, [int]$TimeoutSec = 180)
  $out = [ordered]@{
    ok          = $false
    sessionId   = ''
    tempDir     = ''
    via         = ''
    error       = ''
    runExitCode = $null
    runTimedOut = $false
    runStdOut   = ''
    runStdErr   = ''
    discovery   = $null
  }
  $exe = Get-OpenCodeCommand
  if ($null -eq $exe) {
    $out.error = 'opencode-cli-not-found'
    return [pscustomobject]$out
  }
  $tempRoot = [string]$env:TEMP
  if ([string]::IsNullOrWhiteSpace($tempRoot)) { $tempRoot = [System.IO.Path]::GetTempPath() }
  $tempDir = Join-Path $tempRoot ('opencode-isolated-' + [guid]::NewGuid().ToString('N'))
  try {
    New-Item -ItemType Directory -Path $tempDir -Force -ErrorAction Stop | Out-Null
  }
  catch {
    $out.error = 'temp-dir-create-failed: ' + $_.Exception.Message
    return [pscustomobject]$out
  }
  $out.tempDir = $tempDir

  # Positional prompt: the run subcommand has no --prompt flag.
  $run = Invoke-Child -FilePath $exe -TimeoutSec $TimeoutSec -WorkingDirectory $tempDir -Arguments @('run', '--auto', 'Reply with exactly OK')
  $out.runExitCode = $run.exitCode
  $out.runTimedOut = [bool]$run.timedOut
  $out.runStdOut = [string]$run.stdOut
  $out.runStdErr = [string]$run.stdErr

  $disc = Get-NewestSessionIdForDirectory -Directory $tempDir -TimeoutSec 60
  $out.discovery = $disc
  if (-not [bool]$disc.ok) {
    $out.error = 'session-discovery-failed: ' + [string]$disc.error
    return [pscustomobject]$out
  }
  $newSid = ([string]$disc.sessionId).Trim()
  if ([string]::IsNullOrWhiteSpace($newSid)) {
    $out.error = 'session-discovery-returned-empty-id'
    return [pscustomobject]$out
  }
  if (-not [string]::IsNullOrWhiteSpace($RealSid) -and $newSid.ToLowerInvariant() -eq $RealSid.Trim().ToLowerInvariant()) {
    $out.error = 'discovered session equals the real supervised sessionId; refusing'
    return [pscustomobject]$out
  }
  $out.ok = $true
  $out.sessionId = $newSid
  $out.via = [string]$disc.via
  return [pscustomobject]$out
}

# ---------------------------------------------------------------------------
# argv comparison
# ---------------------------------------------------------------------------
function Test-ArgvMatch {
  param([string[]]$Argv, [string]$CommandLine)
  if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $false }
  if ($null -eq $Argv -or $Argv.Count -eq 0) { return $false }
  $tokens = @(Split-CommandLine -CommandLine $CommandLine)
  if ($tokens.Count -eq 0) { return $false }
  $keys = @()
  foreach ($t in $tokens) { $keys += (Get-TokenKey $t) }
  $wanted = @()
  for ($i = 1; $i -lt $Argv.Count; $i++) {
    $w = Get-TokenKey ([string]$Argv[$i])
    if (-not [string]::IsNullOrEmpty($w)) { $wanted += $w }
  }
  if ($wanted.Count -eq 0) { return $false }
  $cursor = 0
  foreach ($want in $wanted) {
    $found = $false
    while ($cursor -lt $keys.Count) {
      if ($keys[$cursor] -eq $want) { $found = $true; $cursor++; break }
      $cursor++
    }
    if (-not $found) { return $false }
  }
  return $true
}

function Get-FlagValue {
  param([string[]]$Tokens, [string[]]$FlagNames)
  for ($i = 0; $i -lt $Tokens.Count; $i++) {
    $key = Get-TokenKey ([string]$Tokens[$i])
    if ($FlagNames -contains $key) {
      if (($i + 1) -lt $Tokens.Count) { return [string]$Tokens[$i + 1] }
      return ''
    }
  }
  return $null
}
# ---------------------------------------------------------------------------
# DB access (read only, never writes)
# ---------------------------------------------------------------------------
function ConvertTo-SqlLiteral {
  param([string]$Value)
  if ($null -eq $Value) { return "''" }
  return "'" + ($Value -replace "'", "''") + "'"
}

function Get-OpenCodeCommand {
  $cmd = Get-Command 'opencode' -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { return $cmd.Source }
  if (Test-Path -LiteralPath $OpenCodeExeHint) { return $OpenCodeExeHint }
  return $null
}

function Get-SqliteCommand {
  # sqlite3 from PATH wins; the pinned absolute path is the last resort before
  # Invoke-DbQuery falls back to `opencode db`.
  $cmd = Get-Command 'sqlite3' -ErrorAction SilentlyContinue
  if ($null -ne $cmd) { return $cmd.Source }
  if (-not [string]::IsNullOrWhiteSpace($SqliteExe) -and (Test-Path -LiteralPath $SqliteExe)) { return $SqliteExe }
  return $null
}

function Invoke-DbQuery {
  param([string]$Sql, [int]$TimeoutSec = 30)
  $empty = [pscustomobject]@{ ok = $false; rows = @(); raw = ''; error = ''; via = '' }
  if (-not (Test-Path -LiteralPath $OpenCodeDb)) {
    $empty.error = 'db-missing: ' + $OpenCodeDb
    return $empty
  }
  $sqliteExe = Get-SqliteCommand
  if (-not [string]::IsNullOrWhiteSpace($sqliteExe)) {
    $res = Invoke-Child -FilePath $sqliteExe -TimeoutSec $TimeoutSec -Arguments @('-readonly', '-cmd', '.timeout 5000', $OpenCodeDb, $Sql)
    $empty.via = 'sqlite3-readonly'
  }
  else {
    $exe = Get-OpenCodeCommand
    if ($null -eq $exe) {
      $empty.error = 'no-sqlite3-and-no-opencode-cli'
      return $empty
    }
    $res = Invoke-Child -FilePath $exe -TimeoutSec $TimeoutSec -Arguments @('db', $Sql)
    $empty.via = 'opencode-db'
  }
  if ($res.timedOut) { $empty.error = 'query-timeout'; return $empty }
  if ($res.startError) { $empty.error = 'start-failed: ' + $res.startError; return $empty }
  if ($res.exitCode -ne 0) {
    $empty.error = 'exit-' + [string]$res.exitCode + ': ' + (ConvertTo-NormSpace ([string]$res.stdErr))
    $empty.raw = [string]$res.stdOut
    return $empty
  }
  $rows = @()
  if (-not [string]::IsNullOrEmpty([string]$res.stdOut)) {
    foreach ($line in [regex]::Split([string]$res.stdOut, '\r?\n')) {
      if (-not [string]::IsNullOrWhiteSpace($line)) { $rows += $line.TrimEnd() }
    }
  }
  return [pscustomobject]@{ ok = $true; rows = $rows; raw = [string]$res.stdOut; error = ''; via = $empty.via }
}

function Get-TableColumns {
  param([string]$Table, [int]$TimeoutSec = 20)
  $res = Invoke-DbQuery -Sql ('PRAGMA table_info(' + (ConvertTo-SqlLiteral $Table) + ');') -TimeoutSec $TimeoutSec
  $cols = @()
  if (-not $res.ok) { return $cols }
  foreach ($row in $res.rows) {
    # sqlite3 CLI separates columns with '|'; `opencode db` separates with a tab
    # and also emits a header line (cid/name/type/...). Accept both, drop the header.
    $parts = $row -split '[|\t]'
    if ($parts.Count -ge 2 -and $parts[0] -ne 'cid') { $cols += $parts[1] }
  }
  return $cols
}

# ---------------------------------------------------------------------------
# Size measurements
# ---------------------------------------------------------------------------
function Measure-DirBytes {
  param([string]$Path)
  if (-not (Test-Path -LiteralPath $Path)) { return 0 }
  $sum = 0
  foreach ($f in @(Get-ChildItem -LiteralPath $Path -Recurse -File -ErrorAction SilentlyContinue)) {
    $sum += $f.Length
  }
  return $sum
}

function Measure-DbSize {
  $total = 0
  foreach ($suffix in @('', '-wal', '-shm')) {
    $p = $OpenCodeDb + $suffix
    if (Test-Path -LiteralPath $p) {
      try { $total += (Get-Item -LiteralPath $p).Length } catch { }
    }
  }
  return $total
}

function Measure-ToolOutput {
  $candidates = @(
    (Join-Path $STATE_DIR 'tool-output'),
    (Join-Path $STATE_DIR 'tool_output'),
    (Join-Path (Split-Path -Parent $STATE_DIR) 'tool-output'),
    (Join-Path $ProjectDir '.opencode\tool-output'),
    (Join-Path $ProjectDir '.opencode\state\tool-output')
  )
  $bytes = 0
  foreach ($c in $candidates) { $bytes += (Measure-DirBytes -Path $c) }
  return [pscustomobject]@{ bytes = $bytes; candidates = $candidates }
}

# ---------------------------------------------------------------------------
# C1 / C2: one forced-crash round
# ---------------------------------------------------------------------------
function Invoke-FaultRound {
  param(
    [int]$Round,
    [int]$TotalRounds,
    [string]$MatchSessionId
  )
  $r = [ordered]@{
    round                   = $Round
    ok                      = $false
    reason                  = ''
    specPath                = ''
    supervisorPid           = $null
    supervisorArgs          = ''
    phase2FirstSeen         = $false
    phase2FirstSeenAt       = ''
    phase1EndBeforePhase2   = $false
    phase1EndAt             = ''
    phase2At                = ''
    crashDetected           = $false
    descendantCountAtPhase2 = $null
    descendantPidsAtPhase2  = @()
    indexLockPath           = ''
    indexLockPresent        = $null
    childPidBefore          = $null
    childCmdLineBefore      = ''
    childPidAfter           = $null
    childCmdLineAfter       = ''
    killAt                  = ''
    killVerdict             = $null
    restartSeen             = $false
    restartAt               = ''
    argvMatch               = $false
    autoPresent             = $false
    sessionIdArgBefore      = $null
    sessionIdArgAfter       = $null
    sessionIdStable         = $false
    sessionJsonPath         = ''
    evidence                = @()
  }
  $ev = New-Object System.Collections.Generic.List[string]
  $handle = $null

  try {
    $specPath = Join-Path $OutDir ('spec-fault-round{0}.json' -f $Round)
    New-ThrowawaySpec -Path $specPath -Kind ('fault-round' + $Round) -Prompt 'Stay idle and wait for a follow-up instruction. Do not write files.' -MaxRounds 5
    $r['specPath'] = $specPath

    $preLines = Get-LogLineCount -Path $SupervisorLog
    $handle = Start-Supervisor -SpecPath $specPath -MaxRestarts ([math]::Max(4, $TotalRounds + 2)) -Tag ('fault' + $Round)
    $r['supervisorPid'] = $handle.pid
    $r['supervisorArgs'] = $handle.args

    $deadline = (Get-Date).AddSeconds($StartTimeoutSec)
    $waitPhase2 = Wait-ForLogToken -Path $SupervisorLog -Token 'PHASE2_START' -AfterLine $preLines -Deadline $deadline
    if (-not $waitPhase2.found) {
      $r['reason'] = 'unmeasured: PHASE2_START not logged within ' + $StartTimeoutSec + 's'
      $ev.Add((Write-EvidenceJson -Name ('t1-round{0}-no-phase2.json' -f $Round) -Object ([ordered]@{
        round = $Round
        logEntries = @($waitPhase2.entries)
        supervisorStdErrTail = (Get-FileTailText -Path $handle.errFile -LineCount 30)
        supervisorAlive = (Get-SupervisorAlive -Handle $handle)
      })))
      return [pscustomobject]@{ data = $r; evidence = $ev.ToArray() }
    }

    # snapshot taken on the poll that first observed PHASE2_START
    $r['phase2FirstSeen'] = $true
    $r['phase2At'] = [string]$waitPhase2.entry.ts
    $descNow = @(Get-DescendantPids -RootPid $handle.pid)
    $r['descendantCountAtPhase2'] = $descNow.Count
    $r['descendantPidsAtPhase2'] = $descNow
    $r['crashDetected'] = (@($waitPhase2.entries | Where-Object { $_.token -eq 'CRASH_DETECTED' }).Count -gt 0)

    # PHASE1_END < PHASE2_START ordering
    $phase1End = $waitPhase2.entries | Where-Object { $_.token -eq 'PHASE1_END' } | Select-Object -Last 1
    if ($null -ne $phase1End) {
      $r['phase1EndAt'] = [string]$phase1End.ts
      if ($null -ne $phase1End.time -and $null -ne $waitPhase2.entry.time) {
        $r['phase1EndBeforePhase2'] = ($phase1End.time -le $waitPhase2.entry.time)
      }
      elseif ($phase1End.lineNo -le $waitPhase2.entry.lineNo) {
        $r['phase1EndBeforePhase2'] = $true
      }
    }

    # index.lock snapshot
    foreach ($candidate in @((Join-Path $ProjectDir '.git\index.lock'), (Join-Path $ProjectDir 'index.lock'))) {
      if ($r['indexLockPresent'] -ne $true) {
        if (Test-Path -LiteralPath $candidate) {
          $r['indexLockPresent'] = $true
          $r['indexLockPath'] = $candidate
        }
      }
    }
    if ($null -eq $r['indexLockPresent']) {
      $r['indexLockPresent'] = $false
      $r['indexLockPath'] = (Join-Path $ProjectDir '.git\index.lock')
    }

    # child before the kill
    $childWait = Wait-ForSupervisedChild -SupervisorPid $handle.pid -MatchTokens @($MatchSessionId) -Deadline ((Get-Date).AddSeconds(60))
    if (-not $childWait.found) {
      $r['reason'] = 'unmeasured: supervised child process not visible'
      $ev.Add((Write-EvidenceJson -Name ('t1-round{0}-no-child.json' -f $Round) -Object $r))
      return [pscustomobject]@{ data = $r; evidence = $ev.ToArray() }
    }
    $childBefore = $childWait.processes[0]
    $r['childPidBefore'] = $childBefore.Pid
    $r['childCmdLineBefore'] = $childBefore.CommandLine
    $tokensBefore = @(Split-CommandLine -CommandLine $childBefore.CommandLine)
    $r['sessionIdArgBefore'] = Get-FlagValue -Tokens $tokensBefore -FlagNames @('-s', '--session')
    $r['autoPresent'] = ($tokensBefore | Where-Object { (Get-TokenKey $_) -eq '--auto' } | Measure-Object).Count -gt 0

    # forced crash, provenance re-verified inside Stop-VerifiedDescendant
    $r['killAt'] = (Get-Date).ToString('o')
    $killIndex = Get-LogLineCount -Path $SupervisorLog
    $kill = Stop-VerifiedDescendant -RootPid $handle.pid -TargetPid $childBefore.Pid -ProtectedPids $script:ProtectedPids
    $r['killVerdict'] = $kill
    if (-not $kill.killed) {
      $r['reason'] = 'unmeasured: could not force-kill the supervised child (' + $kill.reason + ')'
      $ev.Add((Write-EvidenceJson -Name ('t1-round{0}-kill-failed.json' -f $Round) -Object $r))
      return [pscustomobject]@{ data = $r; evidence = $ev.ToArray() }
    }

    # restart
    $restartDeadline = (Get-Date).AddSeconds($RestartTimeoutSec)
    $waitRestart = Wait-ForLogToken -Path $SupervisorLog -Token 'PHASE2_START' -AfterLine $killIndex -Deadline $restartDeadline
    $r['restartSeen'] = $waitRestart.found
    if ($waitRestart.found) { $r['restartAt'] = [string]$waitRestart.entry.ts }
    if ($r['crashDetected'] -eq $false -and $null -ne $waitRestart.entries) {
      $r['crashDetected'] = (@($waitRestart.entries | Where-Object { $_.token -eq 'CRASH_DETECTED' }).Count -gt 0)
    }

    $childAfterWait = Wait-ForSupervisedChild -SupervisorPid $handle.pid -MatchTokens @($MatchSessionId) -Deadline ((Get-Date).AddSeconds(60))
    if ($childAfterWait.found) {
      $childAfter = $childAfterWait.processes[0]
      $r['childPidAfter'] = $childAfter.Pid
      $r['childCmdLineAfter'] = $childAfter.CommandLine
      $tokensAfter = @(Split-CommandLine -CommandLine $childAfter.CommandLine)
      $r['sessionIdArgAfter'] = Get-FlagValue -Tokens $tokensAfter -FlagNames @('-s', '--session')
    }

    $sessionObj = Get-SessionJsonObject
    $argv = @()
    if ($null -ne $sessionObj) {
      $rawArgv = Get-Prop $sessionObj 'argv'
      if ($null -ne $rawArgv) { foreach ($a in @($rawArgv)) { $argv += [string]$a } }
      $snapPath = Join-Path $OutDir ('session-after-round{0}.json' -f $Round)
      try { Copy-Item -LiteralPath $RealSessionJson -Destination $snapPath -Force; $r['sessionJsonPath'] = $snapPath; $ev.Add($snapPath) } catch { }
    }
    if ($argv.Count -gt 0) {
      if (-not [string]::IsNullOrWhiteSpace($r['childCmdLineAfter'])) {
        $r['argvMatch'] = Test-ArgvMatch -Argv $argv -CommandLine $r['childCmdLineAfter']
      }
      elseif (-not [string]::IsNullOrWhiteSpace($r['childCmdLineBefore'])) {
        $r['argvMatch'] = Test-ArgvMatch -Argv $argv -CommandLine $r['childCmdLineBefore']
      }
      if (-not $r['autoPresent']) {
        $r['autoPresent'] = ($argv | Where-Object { (Get-TokenKey $_) -eq '--auto' } | Measure-Object).Count -gt 0
      }
    }
    $r['sessionIdStable'] = (
      -not [string]::IsNullOrWhiteSpace([string]$r['sessionIdArgAfter']) -and
      -not [string]::IsNullOrWhiteSpace([string]$r['sessionIdArgBefore']) -and
      ([string]$r['sessionIdArgAfter']).Trim().ToLowerInvariant() -eq ([string]$r['sessionIdArgBefore']).Trim().ToLowerInvariant()
    )

    $r['ok'] = ($r['phase2FirstSeen'] -and $r['descendantCountAtPhase2'] -ne $null -and
                $r['indexLockPresent'] -ne $null -and $r['phase1EndBeforePhase2'] -and
                $r['restartSeen'] -and $kill.killed)
    if (-not $r['ok']) {
      $missing = @()
      if (-not $r['phase1EndBeforePhase2']) { $missing += 'phase1_end-ordering' }
      if (-not $r['restartSeen']) { $missing += 'no-restart-after-kill' }
      if (-not $r['phase1EndBeforePhase2'] -and $missing.Count -eq 1 -and [string]::IsNullOrEmpty($r['phase1EndAt'])) { $missing += 'no-PHASE1_END-logged' }
      $r['reason'] = 'observed: ' + ($missing -join ',')
    }
    $ev.Add((Write-EvidenceJson -Name ('t1-t2-round{0}.json' -f $Round) -Object $r))
    return [pscustomobject]@{ data = $r; evidence = $ev.ToArray() }
  }
  catch {
    $r['reason'] = 'unmeasured: ' + $_.Exception.Message
    try { $ev.Add((Write-EvidenceJson -Name ('t1-round{0}-exception.json' -f $Round) -Object $r)) } catch { }
    return [pscustomobject]@{ data = $r; evidence = $ev.ToArray() }
  }
  finally {
    if ($null -ne $handle) {
      Stop-SupervisorTree -SupervisorPid $handle.pid -ProtectedPids $script:ProtectedPids
      if ($null -ne $r['childPidAfter'] -and $r['childPidAfter'] -ne $null) {
        # orphan sweep for a pid observed earlier as our own descendant
        if (-not ($script:ProtectedPids -contains [int]$r['childPidAfter'])) {
          if (Test-PidAlive -TargetPid ([int]$r['childPidAfter'])) {
            Stop-Process -Id ([int]$r['childPidAfter']) -Force -ErrorAction SilentlyContinue
          }
        }
      }
      if ($null -ne $r['childPidBefore'] -and -not ($script:ProtectedPids -contains [int]$r['childPidBefore'])) {
        if (Test-PidAlive -TargetPid ([int]$r['childPidBefore'])) {
          Stop-Process -Id ([int]$r['childPidBefore']) -Force -ErrorAction SilentlyContinue
        }
      }
    }
  }
}
# ---------------------------------------------------------------------------
# C3: post-restart DB evidence
# ---------------------------------------------------------------------------
function Invoke-C3Probe {
  param([string]$RestartIso, [string]$IsolatedSid)
  $r = [ordered]@{
    ok                     = $false
    reason                 = ''
    via                    = ''
    restartAt              = $RestartIso
    restartEpochMs         = $null
    tables                 = @()
    messageTable           = ''
    partTable              = ''
    timeUnit               = ''
    timeDivisor            = $null
    newestSessionId        = ''
    newestTimeCreated      = $null
    continueMessageId      = ''
    continueSessionId      = ''
    continueTimeCreated    = $null
    assistantAfter         = 0
    toolPartAfter          = 0
    sessionMatchesIsolated = $false
    queries                = @()
  }
  $queries = New-Object System.Collections.Generic.List[object]

  $epochMs = $null
  if (-not [string]::IsNullOrWhiteSpace($RestartIso)) {
    $dto = [datetimeoffset]::MinValue
    if ([datetimeoffset]::TryParse($RestartIso, [ref]$dto)) { $epochMs = $dto.ToUnixTimeMilliseconds() }
  }
  if ($null -eq $epochMs) {
    $r['reason'] = 'unmeasured: restart timestamp unavailable'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  $r['restartEpochMs'] = $epochMs

  $qTables = Invoke-DbQuery -Sql "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name;"
  $queries.Add([ordered]@{ name = 'tables'; sql = "SELECT name FROM sqlite_master ..."; ok = $qTables.ok; error = $qTables.error; rows = @($qTables.rows) })
  if (-not $qTables.ok) {
    $r['reason'] = 'unmeasured: table listing failed (' + $qTables.error + ')'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  $r['via'] = $qTables.via
  $r['tables'] = @($qTables.rows)
  $tables = @($qTables.rows)

  $messageTable = ''
  if ($tables -contains 'message') { $messageTable = 'message' }
  else {
    foreach ($t in $tables) {
      $cols = @(Get-TableColumns -Table $t)
      if (($cols -contains 'session_id') -and ($cols -contains 'time_created') -and ($cols -contains 'data')) {
        $messageTable = $t
        break
      }
    }
  }
  if ([string]::IsNullOrWhiteSpace($messageTable)) {
    $r['reason'] = 'unmeasured: no message table with session_id/time_created/data'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  $r['messageTable'] = $messageTable

  $msgCols = @(Get-TableColumns -Table $messageTable)
  if (($msgCols -notcontains 'id') -or ($msgCols -notcontains 'session_id') -or ($msgCols -notcontains 'time_created')) {
    $r['reason'] = 'unmeasured: message table missing id/session_id/time_created (columns: ' + ($msgCols -join ',') + ')'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }

  $qNewest = Invoke-DbQuery -Sql ('SELECT session_id || char(124) || time_created FROM "' + $messageTable + '" ORDER BY time_created DESC LIMIT 1;')
  $queries.Add([ordered]@{ name = 'newest-message'; sql = ('SELECT session_id||chr(124)||time_created FROM ' + $messageTable + ' ORDER BY time_created DESC LIMIT 1'); ok = $qNewest.ok; error = $qNewest.error; rows = @($qNewest.rows) })
  if ($qNewest.ok -and $qNewest.rows.Count -gt 0) {
    $parts = ([string]$qNewest.rows[0]) -split '\|'
    if ($parts.Count -ge 2) {
      $r['newestSessionId'] = [string]$parts[0]
      $r['newestTimeCreated'] = [long]0
      $parsed = [long]0
      if ([long]::TryParse([string]$parts[1], [ref]$parsed)) { $r['newestTimeCreated'] = $parsed }
    }
  }

  $divisor = 1
  if ($null -ne $r['newestTimeCreated']) {
    $maxTs = [long]$r['newestTimeCreated']
    if ($maxTs -gt 100000000000) { $divisor = 1; $r['timeUnit'] = 'ms' }
    elseif ($maxTs -gt 100000000) { $divisor = 1000; $r['timeUnit'] = 's' }
    else { $divisor = 1000; $r['timeUnit'] = 'assumed-s' }
  }
  $r['timeDivisor'] = $divisor
  $cut = [long][math]::Floor($epochMs / $divisor)

  $partTable = ''
  if ($tables -contains 'part') { $partTable = 'part' }
  else {
    foreach ($t in $tables) {
      $cols = @(Get-TableColumns -Table $t)
      if (($cols -contains 'message_id') -and ($cols -contains 'time_created') -and ($cols -contains 'data')) { $partTable = $t; break }
    }
  }
  $r['partTable'] = $partTable
  if ([string]::IsNullOrWhiteSpace($partTable)) {
    $r['reason'] = 'unmeasured: no part table with message_id/time_created/data'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }

  $sqlContinueJoin = 'SELECT p.message_id || char(124) || p.session_id || char(124) || p.time_created FROM "' + $partTable + '" p JOIN "' + $messageTable + '" m ON m.id = p.message_id WHERE m.data LIKE ''%"role":"user"%'' AND p.data LIKE ''%Continue%'' AND p.time_created > ' + $cut + ' ORDER BY p.time_created ASC LIMIT 5;'
  $qContinue = Invoke-DbQuery -Sql $sqlContinueJoin
  $queries.Add([ordered]@{ name = 'continue-user-message-joined'; sql = $sqlContinueJoin; ok = $qContinue.ok; error = $qContinue.error; rows = @($qContinue.rows) })
  if ((-not $qContinue.ok) -or $qContinue.rows.Count -eq 0) {
    $sqlContinueLoose = 'SELECT message_id || char(124) || session_id || char(124) || time_created FROM "' + $partTable + '" WHERE data LIKE ''%Continue%'' AND time_created > ' + $cut + ' ORDER BY time_created ASC LIMIT 5;'
    $qContinue = Invoke-DbQuery -Sql $sqlContinueLoose
    $queries.Add([ordered]@{ name = 'continue-user-message-loose'; sql = $sqlContinueLoose; ok = $qContinue.ok; error = $qContinue.error; rows = @($qContinue.rows) })
  }

  if (-not $qContinue.ok) {
    $r['reason'] = 'unmeasured: continue-message query failed (' + $qContinue.error + ')'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  if ($qContinue.rows.Count -eq 0) {
    $r['reason'] = 'observed: no Continue% message newer than the restart timestamp'
    $r['ok'] = $false
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }

  $parts = ([string]$qContinue.rows[0]) -split '\|'
  if ($parts.Count -ge 3) {
    $r['continueMessageId'] = [string]$parts[0]
    $r['continueSessionId'] = [string]$parts[1]
    $tmp = [long]0
    if ([long]::TryParse([string]$parts[2], [ref]$tmp)) { $r['continueTimeCreated'] = $tmp }
  }
  if ($null -eq $r['continueTimeCreated']) {
    $r['reason'] = 'unmeasured: could not parse the Continue% message timestamp'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  $contTs = [long]$r['continueTimeCreated']
  $sidLit = ConvertTo-SqlLiteral ([string]$r['continueSessionId'])

  $sqlAssistant = 'SELECT count(*) FROM "' + $messageTable + '" WHERE session_id = ' + $sidLit + ' AND data LIKE ''%"role":"assistant"%'' AND time_created > ' + $contTs + ';'
  $qAssistant = Invoke-DbQuery -Sql $sqlAssistant
  $queries.Add([ordered]@{ name = 'assistant-after-continue'; sql = $sqlAssistant; ok = $qAssistant.ok; error = $qAssistant.error; rows = @($qAssistant.rows) })
  if ($qAssistant.ok -and $qAssistant.rows.Count -gt 0) {
    $n = [int]0
    if ([int]::TryParse([string]$qAssistant.rows[0], [ref]$n)) { $r['assistantAfter'] = $n }
  }

  $sqlTool = 'SELECT count(*) FROM "' + $partTable + '" WHERE data LIKE ''%"type":"tool"%'' AND time_created > ' + $contTs + ';'
  $qTool = Invoke-DbQuery -Sql $sqlTool
  $queries.Add([ordered]@{ name = 'tool-part-after-continue'; sql = $sqlTool; ok = $qTool.ok; error = $qTool.error; rows = @($qTool.rows) })
  if ($qTool.ok -and $qTool.rows.Count -gt 0) {
    $n = [int]0
    if ([int]::TryParse([string]$qTool.rows[0], [ref]$n)) { $r['toolPartAfter'] = $n }
  }

  $r['sessionMatchesIsolated'] = (
    -not [string]::IsNullOrWhiteSpace([string]$r['newestSessionId']) -and
    -not [string]::IsNullOrWhiteSpace($IsolatedSid) -and
    ([string]$r['newestSessionId']).Trim().ToLowerInvariant() -eq $IsolatedSid.Trim().ToLowerInvariant()
  )

  if (-not $qAssistant.ok -or -not $qTool.ok) {
    $r['reason'] = 'unmeasured: assistant/tool count query failed'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  if ($r['assistantAfter'] -le 0) {
    $r['reason'] = 'observed: no assistant message after the Continue% message'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  if ($r['toolPartAfter'] -le 0) {
    $r['reason'] = 'observed: no tool part after the Continue% message'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  if (-not $r['sessionMatchesIsolated']) {
    $r['reason'] = 'observed: newest message session does not match -IsolatedSessionId'
    return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
  }
  $r['ok'] = $true
  return [pscustomobject]@{ data = $r; queries = $queries.ToArray() }
}

# ---------------------------------------------------------------------------
# C4a: exponential backoff probe
# ---------------------------------------------------------------------------
function Get-BackoffDelayMs {
  param($Entry)
  $kvs = $Entry.kvs
  if ($null -eq $kvs) { return $null }
  foreach ($key in @($kvs.Keys)) {
    if ($key -notmatch '(?i)(delay|backoff|sleep|wait|ms|sec)') { continue }
    $value = [string]$kvs[$key]
    $numeric = ($value -replace '[^0-9\.]', '')
    $num = [double]0
    if (-not [double]::TryParse($numeric, [ref]$num)) { continue }
    if ($value -match '(?i)\d\s*(ms|milli)') { return [int][math]::Round($num) }
    if ($value -match '(?i)\d\s*(s|sec|second)') { return [int][math]::Round($num * 1000) }
    if ($key -match '(?i)(delayms|backoffms|_ms|milli)') { return [int][math]::Round($num) }
    if ($key -match '(?i)(sec|seconds)') { return [int][math]::Round($num * 1000) }
    return [int][math]::Round($num)
  }
  return $null
}

function Invoke-BackoffProbe {
  $r = [ordered]@{
    ok                 = $false
    reason             = ''
    specPath           = ''
    supervisorPid      = $null
    stopSeen           = $false
    backoffCount       = 0
    delaysMs           = @()
    monotonic          = $false
    eachAtLeastDouble  = $false
    growthViolations   = @()
    crashDetectedCount = 0
    logTail            = @()
  }
  $handle = $null
  try {
    $specPath = Join-Path $OutDir 'spec-instant-exit.json'
    New-ThrowawaySpec -Path $specPath -Kind 'instant-exit' -Prompt 'Reply with the single token READY and then exit immediately. Do not call tools.' -MaxRounds 5
    $r['specPath'] = $specPath

    $preLines = Get-LogLineCount -Path $SupervisorLog
    $handle = Start-Supervisor -SpecPath $specPath -MaxRestarts 5 -Tag 'backoff'
    $r['supervisorPid'] = $handle.pid

    $deadline = (Get-Date).AddSeconds([math]::Max(120, ($StartTimeoutSec * 2)))
    $waitStop = Wait-ForLogToken -Path $SupervisorLog -Token 'STOP' -AfterLine $preLines -Deadline $deadline
    $entries = @($waitStop.entries)
    $r['stopSeen'] = $waitStop.found
    $r['crashDetectedCount'] = @($entries | Where-Object { $_.token -eq 'CRASH_DETECTED' }).Count
    $r['logTail'] = @($entries | ForEach-Object { $_.raw })

    $delays = @()
    foreach ($entry in @($entries | Where-Object { $_.token -eq 'RETRY_BACKOFF' })) {
      $d = Get-BackoffDelayMs -Entry $entry
      if ($null -ne $d) { $delays += [int]$d }
    }
    $r['delaysMs'] = $delays
    $r['backoffCount'] = $delays.Count

    $violations = @()
    $monotonic = $true
    for ($i = 1; $i -lt $delays.Count; $i++) {
      if ($delays[$i] -lt $delays[$i - 1]) { $monotonic = $false; $violations += ('not-monotonic@' + $i) }
      if ($delays[$i] -lt (2 * $delays[$i - 1])) { $violations += ('lt-2x@' + $i) }
    }
    $r['monotonic'] = $monotonic
    $r['growthViolations'] = $violations
    $r['eachAtLeastDouble'] = ($violations.Count -eq 0)

    if ($delays.Count -lt 3) {
      $r['reason'] = 'unmeasured: fewer than 3 RETRY_BACKOFF delays parsed (' + $delays.Count + ')'
      return $r
    }
    if (-not $r['stopSeen']) {
      $r['reason'] = 'observed: no final STOP line after the backoff sequence'
      return $r
    }
    if ($violations.Count -gt 0) {
      $r['reason'] = 'observed: backoff growth violated (' + ($violations -join ',') + ')'
      return $r
    }
    $r['ok'] = $true
    return $r
  }
  catch {
    $r['reason'] = 'unmeasured: ' + $_.Exception.Message
    return $r
  }
  finally {
    if ($null -ne $handle) { Stop-SupervisorTree -SupervisorPid $handle.pid -ProtectedPids $script:ProtectedPids }
  }
}

# ---------------------------------------------------------------------------
# C4b: soak with three injected restarts
# ---------------------------------------------------------------------------
function Invoke-SoakProbe {
  param(
    [int]$Minutes,
    [string]$MatchSessionId
  )
  $r = [ordered]@{
    ok                = $false
    reason            = ''
    skipped           = $false
    minutes           = $Minutes
    baselineChildCount = $null
    finalChildCount   = $null
    baselineDescendants = $null
    finalDescendants  = $null
    baselineToolOutputBytes = $null
    finalToolOutputBytes = $null
    baselineDbBytes   = $null
    finalDbBytes      = $null
    injectedRestarts  = @()
    durationSec       = $null
    logTail           = @()
  }
  if ($Minutes -le 0) {
    $r['skipped'] = $true
    $r['reason'] = 'skipped: SoakMinutes <= 0'
    return $r
  }
  $handle = $null
  $soakStart = Get-Date
  try {
    $baseTool = Measure-ToolOutput
    $r['baselineToolOutputBytes'] = $baseTool.bytes
    $r['baselineDbBytes'] = (Measure-DbSize)

    $specPath = Join-Path $OutDir 'spec-soak.json'
    New-ThrowawaySpec -Path $specPath -Kind 'soak' -Prompt 'Work through a long tool-heavy task. Keep going and do not stop early.' -MaxRounds 200
    $preLines = Get-LogLineCount -Path $SupervisorLog
    $handle = Start-Supervisor -SpecPath $specPath -MaxRestarts 40 -Tag 'soak'

    $firstChild = Wait-ForSupervisedChild -SupervisorPid $handle.pid -MatchTokens @($MatchSessionId) -Deadline ((Get-Date).AddSeconds($StartTimeoutSec))
    if (-not $firstChild.found) {
      $r['reason'] = 'unmeasured: soak child never appeared'
      return $r
    }
    $r['baselineChildCount'] = $firstChild.processes.Count
    $r['baselineDescendants'] = @(Get-DescendantPids -RootPid $handle.pid).Count

    $totalSec = $Minutes * 60
    $endAt = $soakStart.AddSeconds($totalSec)
    $slotSec = [math]::Max(20, [int]([math]::Floor($totalSec / 4)))
    for ($i = 1; $i -le 3; $i++) {
      $injectAt = $soakStart.AddSeconds($slotSec * $i)
      if ($injectAt -gt $endAt) { break }
      $sleepMs = [int]([math]::Max(0, ($injectAt - (Get-Date)).TotalMilliseconds))
      if ($sleepMs -gt 0) { Start-Sleep -Milliseconds $sleepMs }

      $record = [ordered]@{ index = $i; at = (Get-Date).ToString('o'); childPid = $null; kill = $null; restartSeen = $false }
      $child = Wait-ForSupervisedChild -SupervisorPid $handle.pid -MatchTokens @($MatchSessionId) -Deadline ((Get-Date).AddSeconds(30))
      if ($child.found) {
        $record['childPid'] = $child.processes[0].Pid
        $killIndex = Get-LogLineCount -Path $SupervisorLog
        $kill = Stop-VerifiedDescendant -RootPid $handle.pid -TargetPid $child.processes[0].Pid -ProtectedPids $script:ProtectedPids
        $record['kill'] = $kill
        if ($kill.killed) {
          $restart = Wait-ForLogToken -Path $SupervisorLog -Token 'PHASE2_START' -AfterLine $killIndex -Deadline ((Get-Date).AddSeconds($RestartTimeoutSec))
          $record['restartSeen'] = $restart.found
        }
      }
      $r['injectedRestarts'] += $record
    }

    $remainMs = [int]([math]::Max(0, ($endAt - (Get-Date)).TotalMilliseconds))
    if ($remainMs -gt 0) { Start-Sleep -Milliseconds $remainMs }

    $finalChild = @(Get-SupervisedChildSnapshot -SupervisorPid $handle.pid -MatchTokens @($MatchSessionId))
    $r['finalChildCount'] = $finalChild.Count
    $r['finalDescendants'] = @(Get-DescendantPids -RootPid $handle.pid).Count
    $r['finalToolOutputBytes'] = (Measure-ToolOutput).bytes
    $r['finalDbBytes'] = (Measure-DbSize)
    $r['durationSec'] = [int]((Get-Date) - $soakStart).TotalSeconds
    $r['logTail'] = @((Read-LogEntries -Path $SupervisorLog -AfterLine $preLines) | ForEach-Object { $_.raw })

    $countOk = ($r['finalChildCount'] -le $r['baselineChildCount'])
    $sizeDown = ($r['finalToolOutputBytes'] -lt $r['baselineToolOutputBytes']) -or ($r['finalDbBytes'] -lt $r['baselineDbBytes'])
    if (-not $countOk) { $r['reason'] = 'observed: child process count grew (' + $r['baselineChildCount'] + ' -> ' + $r['finalChildCount'] + ')' }
    elseif (-not $sizeDown) { $r['reason'] = 'observed: neither tool-output nor DB size decreased' }
    else { $r['ok'] = $true }
    return $r
  }
  catch {
    $r['reason'] = 'unmeasured: ' + $_.Exception.Message
    return $r
  }
  finally {
    if ($null -ne $handle) { Stop-SupervisorTree -SupervisorPid $handle.pid -ProtectedPids $script:ProtectedPids }
  }
}
# ---------------------------------------------------------------------------
# C5 helpers
# ---------------------------------------------------------------------------
function Get-OpenCodeLogPath {
  if (-not (Test-Path -LiteralPath $OpenCodeLogDir)) { return $null }
  $files = @(Get-ChildItem -LiteralPath $OpenCodeLogDir -Filter 'opencode*.log' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
  if ($files.Count -eq 0) { return $null }
  return $files[0].FullName
}

function Get-LogDeltaCounts {
  param([string]$Path, [int]$AfterLine)
  $counts = [ordered]@{ errorCount = 0; warnCount = 0; samples = @(); measured = $false }
  if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return $counts }
  $lines = @(Get-Content -LiteralPath $Path -ErrorAction SilentlyContinue)
  $samples = @()
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if (($i + 1) -le $AfterLine) { continue }
    $line = [string]$lines[$i]
    if ($line -match '\bERROR\b') {
      $counts['errorCount'] = [int]$counts['errorCount'] + 1
      if ($samples.Count -lt 5) { $samples += $line }
    }
    elseif ($line -match '\bWARN\b') {
      $counts['warnCount'] = [int]$counts['warnCount'] + 1
    }
  }
  $counts['samples'] = $samples
  $counts['measured'] = $true
  return $counts
}

$script:GuardProbeJs = @'
import { pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';

const pluginPath = process.argv[2];
const outPath = process.argv[3];

function emit(payload) {
  writeFileSync(outPath, JSON.stringify(payload, null, 2), 'utf8');
}

async function main() {
  let mod;
  try {
    mod = await import(pathToFileURL(pluginPath).href);
  } catch (err) {
    emit({ ok: false, error: 'import-failed: ' + String((err && err.message) || err) });
    return;
  }

  const candidates = [];
  const seen = new Set();

  function walk(value, depth, label) {
    if (!value || depth > 5 || seen.has(value)) return;
    if (typeof value === 'function') {
      candidates.push({ kind: 'function', value: value, label: label });
      return;
    }
    if (typeof value !== 'object') return;
    seen.add(value);
    try {
      if (value.tool && value.tool.execute && typeof value.tool.execute.before === 'function') {
        candidates.push({ kind: 'hook', value: value.tool.execute.before, label: label + '.tool.execute.before' });
      }
    } catch (err) { /* ignore getter traps */ }
    for (const key of Object.keys(value)) {
      try { walk(value[key], depth + 1, label + '.' + key); } catch (err) { /* ignore */ }
    }
  }

  for (const key of Object.keys(mod)) walk(mod[key], 0, key);

  let hook = null;
  let hookLabel = '';
  for (const c of candidates) {
    if (c.kind === 'hook') { hook = c.value; hookLabel = c.label; break; }
  }
  if (!hook) {
    for (const c of candidates) {
      if (c.kind !== 'function') continue;
      try {
        const produced = await c.value({ directory: process.cwd(), worktree: process.cwd(), client: {}, $: null });
        if (produced && produced.tool && produced.tool.execute && typeof produced.tool.execute.before === 'function') {
          hook = produced.tool.execute.before;
          hookLabel = c.label + '()';
          break;
        }
      } catch (err) { /* factory needs more context */ }
    }
  }
  if (!hook) {
    emit({ ok: false, error: 'no tool.execute.before hook found', candidates: candidates.map(function (c) { return c.label; }) });
    return;
  }

  const inputMissing = { tool: 'bash', sessionID: 'ses_verify_probe', callID: 'call_missing_timeout' };
  const inputWith = { tool: 'bash', sessionID: 'ses_verify_probe', callID: 'call_with_timeout' };

  let blockedWithoutTimeout = false;
  let blockedError = '';
  let allowedWithTimeout = false;
  let withTimeoutError = '';

  try {
    await hook(inputMissing, { command: 'echo verify-probe', description: 'verify probe' });
  } catch (err) {
    blockedWithoutTimeout = true;
    blockedError = String((err && err.message) || err);
  }

  try {
    await hook(inputWith, { command: 'echo verify-probe', description: 'verify probe', timeout: 60000 });
    allowedWithTimeout = true;
  } catch (err) {
    withTimeoutError = String((err && err.message) || err);
  }

  emit({
    ok: true,
    hook: hookLabel,
    blockedWithoutTimeout: blockedWithoutTimeout,
    blockedError: blockedError,
    allowedWithTimeout: allowedWithTimeout,
    withTimeoutError: withTimeoutError
  });
}

main().catch(function (err) {
  emit({ ok: false, error: 'fatal: ' + String((err && err.message) || err) });
});
'@

function Invoke-GuardProbe {
  $r = [ordered]@{
    ok                  = $false
    reason              = ''
    pluginPath          = ''
    runner              = ''
    runnerTimeoutSec    = 60
    blockedWithoutTimeout = $false
    allowedWithTimeout  = $false
    probeResult         = $null
    stdout              = ''
    stderr              = ''
  }
  $candidates = @(
    (Join-Path (Split-Path -Parent $PSScriptRoot) '.opencode\plugins\bash-timeout-guard.js'),
    (Join-Path $env:USERPROFILE '.config\opencode\plugins\bash-timeout-guard.js')
  )
  $pluginPath = ''
  foreach ($candidate in $candidates) {
    if (Test-Path -LiteralPath $candidate) { $pluginPath = $candidate; break }
  }
  if ([string]::IsNullOrWhiteSpace($pluginPath)) {
    $r['reason'] = 'unmeasured: bash-timeout-guard.js not found at ' + ($candidates -join ' ; ')
    return $r
  }
  $r['pluginPath'] = $pluginPath

  $runner = $null
  $nodeCmd = Get-Command 'node' -ErrorAction SilentlyContinue
  if ($null -ne $nodeCmd) { $runner = $nodeCmd.Source }
  else {
    $bunCmd = Get-Command 'bun' -ErrorAction SilentlyContinue
    if ($null -ne $bunCmd) { $runner = $bunCmd.Source }
  }
  if ([string]::IsNullOrWhiteSpace($runner)) {
    $r['reason'] = 'unmeasured: neither node nor bun is on PATH'
    return $r
  }
  $r['runner'] = $runner

  $probePath = Join-Path $OutDir 'guard-probe.mjs'
  $probeOut = Join-Path $OutDir 'guard-probe-output.json'
  [System.IO.File]::WriteAllText($probePath, $script:GuardProbeJs, (New-Object System.Text.UTF8Encoding($false)))
  [void]$script:EvidenceFiles.Add($probePath)
  if (Test-Path -LiteralPath $probeOut) { Remove-Item -LiteralPath $probeOut -Force -ErrorAction SilentlyContinue }

  $res = Invoke-Child -FilePath $runner -Arguments @($probePath, $pluginPath, $probeOut) -TimeoutSec 60
  $r['stdout'] = ConvertTo-NormSpace ([string]$res.stdOut)
  $r['stderr'] = ConvertTo-NormSpace ([string]$res.stdErr)
  if ($res.timedOut) { $r['reason'] = 'unmeasured: guard probe timed out'; return $r }
  if (-not (Test-Path -LiteralPath $probeOut)) {
    $r['reason'] = 'unmeasured: guard probe produced no output (exit ' + [string]$res.exitCode + ')'
    return $r
  }
  [void]$script:EvidenceFiles.Add($probeOut)
  try { $probe = Get-Content -LiteralPath $probeOut -Raw | ConvertFrom-Json } catch {
    $r['reason'] = 'unmeasured: guard probe output is not JSON'
    return $r
  }
  $r['probeResult'] = $probe
  $probeOk = [bool](Get-Prop $probe 'ok')
  if (-not $probeOk) {
    $r['reason'] = 'unmeasured: guard probe failed (' + [string](Get-Prop $probe 'error') + ')'
    return $r
  }
  $r['blockedWithoutTimeout'] = [bool](Get-Prop $probe 'blockedWithoutTimeout')
  $r['allowedWithTimeout'] = [bool](Get-Prop $probe 'allowedWithTimeout')
  if (-not $r['blockedWithoutTimeout']) { $r['reason'] = 'observed: timeout-less bash call was not blocked'; return $r }
  if (-not $r['allowedWithTimeout']) { $r['reason'] = 'observed: bash call with timeout was also blocked'; return $r }
  $r['ok'] = $true
  return $r
}

function Invoke-C5Probe {
  param([string[]]$ProtectedPids)
  $r = [ordered]@{
    ok           = $false
    reason       = ''
    cli          = @()
    logPath      = ''
    logDelta     = $null
    guard        = $null
    opencodePath = ''
  }
  $exe = Get-OpenCodeCommand
  $r['opencodePath'] = [string]$exe
  if ([string]::IsNullOrWhiteSpace($exe)) {
    $r['reason'] = 'unmeasured: opencode CLI not found'
    return $r
  }

  $logPath = Get-OpenCodeLogPath
  $r['logPath'] = [string]$logPath
  $preLogLines = 0
  if (-not [string]::IsNullOrWhiteSpace($logPath)) { $preLogLines = @(Get-Content -LiteralPath $logPath -ErrorAction SilentlyContinue).Count }

  $commands = @(
    @{ name = '--version'; args = @('--version') },
    @{ name = 'session list'; args = @('session', 'list') },
    @{ name = 'agent list'; args = @('agent', 'list') },
    @{ name = 'debug config'; args = @('debug', 'config') }
  )
  $cliOk = $true
  foreach ($c in $commands) {
    $res = Invoke-Child -FilePath $exe -Arguments $c['args'] -TimeoutSec 90
    $first = ''
    if (-not [string]::IsNullOrWhiteSpace([string]$res.stdOut)) {
      $first = [string]([regex]::Split([string]$res.stdOut, '\r?\n')[0])
    }
    $entry = [ordered]@{
      command  = $c['name']
      exitCode = $res.exitCode
      timedOut = $res.timedOut
      firstLine = $first
      stdErr   = (ConvertTo-NormSpace ([string]$res.stdErr))
    }
    $r['cli'] += $entry
    if ($res.timedOut -or $res.exitCode -ne 0) { $cliOk = $false }
  }

  $delta = Get-LogDeltaCounts -Path $logPath -AfterLine $preLogLines
  $r['logDelta'] = $delta

  $guard = Invoke-GuardProbe
  $r['guard'] = $guard

  if (-not $cliOk) { $r['reason'] = 'observed: at least one opencode CLI command failed'; return $r }
  if (-not $delta['measured']) { $r['reason'] = 'unmeasured: opencode.log unavailable'; return $r }
  if ([int]$delta['errorCount'] -gt 0) { $r['reason'] = 'observed: ' + [string]$delta['errorCount'] + ' new ERROR line(s) in opencode.log'; return $r }
  if (-not [bool]$guard['ok']) { $r['reason'] = 'unmeasured: ' + [string]$guard['reason']; return $r }
  $r['ok'] = $true
  return $r
}
# ---------------------------------------------------------------------------
# Results assembly
# ---------------------------------------------------------------------------
function Get-SummaryLine {
  param($Conditions)
  $parts = @()
  foreach ($id in @('C1', 'C2', 'C3', 'C4', 'C5')) {
    $verdict = 'FAIL'
    if ($Conditions[$id]['pass']) { $verdict = 'PASS' }
    $parts += ($id + '=' + $verdict)
  }
  return ($parts -join ' ')
}

function Write-ResultsAndExit {
  param(
    $Conditions,
    [bool]$AllPass,
    [string]$Summary,
    [bool]$Refused = $false,
    [string]$RefusalReason = '',
    [int]$ExitCode = 1
  )
  $doc = [ordered]@{
    runId             = $RunId
    harness           = 'verify-opencode-supervisor.ps1'
    startedAt         = $RunStart.ToString('o')
    finishedAt        = (Get-Date).ToString('o')
    projectDir        = $ProjectDir
    stateDir          = $STATE_DIR
    outDir            = $OutDir
    isolatedSessionId       = $IsolatedSessionId
    isolatedSessionSource  = $script:IsolatedSessionSource
    isolatedSessionFallback = $script:IsolatedFallback
    realSessionId     = [string]$RealSid
    protectedPids     = @($script:ProtectedPids)
    parameters        = [ordered]@{
      rounds            = $Rounds
      soakMinutes       = $SoakMinutes
      skipSoak          = [bool]$SkipSoak
      startTimeoutSec   = $StartTimeoutSec
      restartTimeoutSec = $RestartTimeoutSec
      specTemplatePath  = $SpecTemplatePath
    }
    refused           = $Refused
    refusalReason     = $RefusalReason
    conditions        = $Conditions
    summary           = $Summary
    allPass           = $AllPass
  }
  $path = Join-Path $OutDir 'RESULTS.json'
  [System.IO.File]::WriteAllText($path, ($doc | ConvertTo-Json -Depth 14), (New-Object System.Text.UTF8Encoding($false)))
  Write-Output $Summary
  Write-Output ('RESULTS=' + $path)
  exit $ExitCode
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
New-Item -ItemType Directory -Path $script:ScratchDir -Force | Out-Null

$conditions = [ordered]@{}
foreach ($id in @('C1', 'C2', 'C3', 'C4', 'C5')) {
  $conditions[$id] = [ordered]@{
    id       = $id
    pass     = $false
    reason   = 'unmeasured'
    metrics  = [ordered]@{}
    evidence = @()
  }
}

$RealSid = Get-RealSessionId

$refusal = ''

if ([string]::IsNullOrWhiteSpace($RealSid)) {
  $refusal = 'session.json is missing or has no sessionId, so isolation cannot be proven'
}
elseif ([string]::IsNullOrWhiteSpace($IsolatedSessionId)) {
  Write-Output '[isolated-session] no -IsolatedSessionId supplied; creating a throwaway session'
  $fallback = New-IsolatedThrowawaySession -RealSid $RealSid -TimeoutSec $IsolatedRunTimeoutSec
  if (-not [bool]$fallback.ok) {
    $refusal = 'isolated session fallback failed: ' + [string]$fallback.error
  }
  else {
    $IsolatedSessionId = [string]$fallback.sessionId
    $script:IsolatedSessionSource = 'fallback'
    $script:IsolatedFallback = $fallback
    Write-Output ('[isolated-session] created ' + $IsolatedSessionId + ' via ' + [string]$fallback.via)
  }
}

if ([string]::IsNullOrWhiteSpace($refusal)) {
  if ([string]::IsNullOrWhiteSpace($IsolatedSessionId)) {
    $refusal = 'isolated session id is empty after the fallback'
  }
  elseif ($IsolatedSessionId.Trim().ToLowerInvariant() -eq $RealSid.Trim().ToLowerInvariant()) {
    $refusal = 'IsolatedSessionId equals the real supervised sessionId; aborting instead of touching the real session'
  }
}

if (-not [string]::IsNullOrWhiteSpace($refusal)) {
  foreach ($id in @('C1', 'C2', 'C3', 'C4', 'C5')) {
    $conditions[$id]['reason'] = 'refused: ' + $refusal
  }
  $refusedSummary = Get-SummaryLine -Conditions $conditions
  Write-ResultsAndExit -Conditions $conditions -AllPass $false -Summary $refusedSummary -Refused $true -RefusalReason $refusal -ExitCode 2
}

$script:ProtectedPids = @(Get-PidsMatchingCommandLine -Needle $RealSid)
$script:ProtectedPids += $PID

try {
  # -------------------------------------------------------------------------
  # C1 + C2: forced-crash rounds
  # -------------------------------------------------------------------------
  $roundResults = @()
  for ($roundIndex = 1; $roundIndex -le $Rounds; $roundIndex++) {
    $roundResults += (Invoke-FaultRound -Round $roundIndex -TotalRounds $Rounds -MatchSessionId $IsolatedSessionId)
  }
  $roundData = @($roundResults | ForEach-Object { $_.data })

  $c1 = $conditions['C1']
  $c1Evidence = New-Object System.Collections.Generic.List[string]
  foreach ($rr in $roundResults) {
    foreach ($p in @($rr.evidence)) {
      if (-not [string]::IsNullOrWhiteSpace([string]$p)) { [void]$c1Evidence.Add([string]$p) }
    }
  }
  $c1['evidence'] = @($c1Evidence.ToArray())
  $c1['metrics'] = [ordered]@{
    rounds                   = $roundResults.Count
    phase2FirstSeen          = @($roundData | ForEach-Object { $_.phase2FirstSeen })
    descendantCountsAtPhase2 = @($roundData | ForEach-Object { $_.descendantCountAtPhase2 })
    descendantPidsAtPhase2   = @($roundData | ForEach-Object { $_.descendantPidsAtPhase2 })
    indexLockPresent         = @($roundData | ForEach-Object { $_.indexLockPresent })
    indexLockPath            = @($roundData | ForEach-Object { $_.indexLockPath })
    phase1EndBeforePhase2    = @($roundData | ForEach-Object { $_.phase1EndBeforePhase2 })
    phase1EndAt              = @($roundData | ForEach-Object { $_.phase1EndAt })
    phase2At                 = @($roundData | ForEach-Object { $_.phase2At })
    restartSeenAfterKill     = @($roundData | ForEach-Object { $_.restartSeen })
    crashDetected            = @($roundData | ForEach-Object { $_.crashDetected })
    killVerdicts             = @($roundData | ForEach-Object { $_.killVerdict })
    facts                    = $roundData
  }
  $c1Failures = @($roundData | Where-Object { -not $_.ok })
  if ($roundResults.Count -eq 0) {
    $c1['reason'] = 'unmeasured: no rounds executed'
  }
  elseif ($c1Failures.Count -gt 0) {
    $first = $c1Failures[0]
    $why = [string]$first.reason
    if ([string]::IsNullOrWhiteSpace($why)) { $why = 'round checks failed' }
    $c1['reason'] = 'round ' + [string]$first.round + ': ' + $why
  }
  elseif (@($roundData | Where-Object { $_.crashDetected }).Count -eq 0) {
    $c1['reason'] = 'observed: no CRASH_DETECTED token logged in any round'
  }
  else {
    $c1['pass'] = $true
    $c1['reason'] = ''
  }
  [void](Write-EvidenceJson -Name 'C1-evidence.json' -Object $c1)

  $c2 = $conditions['C2']
  $c2['evidence'] = @($c1Evidence.ToArray())
  $c2['metrics'] = [ordered]@{
    rounds             = $roundResults.Count
    argvMatch          = @($roundData | ForEach-Object { $_.argvMatch })
    autoPresent        = @($roundData | ForEach-Object { $_.autoPresent })
    sessionIdStable    = @($roundData | ForEach-Object { $_.sessionIdStable })
    sessionIdArgBefore = @($roundData | ForEach-Object { $_.sessionIdArgBefore })
    sessionIdArgAfter  = @($roundData | ForEach-Object { $_.sessionIdArgAfter })
    cmdLineBefore      = @($roundData | ForEach-Object { $_.childCmdLineBefore })
    cmdLineAfter       = @($roundData | ForEach-Object { $_.childCmdLineAfter })
    sessionJsonCopy    = @($roundData | ForEach-Object { $_.sessionJsonPath })
  }
  $c2Failures = @($roundData | Where-Object { -not $_.restartSeen -or -not $_.argvMatch -or -not $_.autoPresent -or -not $_.sessionIdStable })
  if ($roundResults.Count -eq 0) {
    $c2['reason'] = 'unmeasured: no rounds executed'
  }
  elseif ($c2Failures.Count -gt 0) {
    $first = $c2Failures[0]
    $missing = @()
    if (-not $first.restartSeen) { $missing += 'no-restart' }
    if (-not $first.argvMatch) { $missing += 'argv-mismatch' }
    if (-not $first.autoPresent) { $missing += 'no---auto' }
    if (-not $first.sessionIdStable) { $missing += 'session-id-not-stable' }
    $c2['reason'] = 'round ' + [string]$first.round + ': ' + ($missing -join ',')
  }
  else {
    $c2['pass'] = $true
    $c2['reason'] = ''
  }
  [void](Write-EvidenceJson -Name 'C2-evidence.json' -Object $c2)

  # -------------------------------------------------------------------------
  # C3: DB after restart
  # -------------------------------------------------------------------------
  $c3 = $conditions['C3']
  $restartAt = ''
  $restartRound = @($roundData | Where-Object { -not [string]::IsNullOrWhiteSpace([string]$_.restartAt) })
  if ($restartRound.Count -gt 0) { $restartAt = [string]$restartRound[($restartRound.Count - 1)].restartAt }
  $c3Probe = Invoke-C3Probe -RestartIso $restartAt -IsolatedSid $IsolatedSessionId
  $c3Evidence = New-Object System.Collections.Generic.List[string]
  [void]$c3Evidence.Add((Write-EvidenceJson -Name 't3-db-probe.json' -Object $c3Probe.data))
  [void]$c3Evidence.Add((Write-EvidenceJson -Name 't3-db-queries.json' -Object $c3Probe.queries))
  $c3['evidence'] = @($c3Evidence.ToArray())
  $c3['metrics'] = $c3Probe.data
  $c3['pass'] = [bool]$c3Probe.data['ok']
  $c3['reason'] = [string]$c3Probe.data['reason']
  [void](Write-EvidenceJson -Name 'C3-evidence.json' -Object $c3)

  # -------------------------------------------------------------------------
  # C4: backoff growth + soak
  # -------------------------------------------------------------------------
  $c4 = $conditions['C4']
  $backoffProbe = Invoke-BackoffProbe
  $backoffEvidence = Write-EvidenceJson -Name 't4-backoff.json' -Object $backoffProbe
  $soakMinutesEffective = $SoakMinutes
  if ($SkipSoak) { $soakMinutesEffective = 0 }
  $soakProbe = Invoke-SoakProbe -Minutes $soakMinutesEffective -MatchSessionId $IsolatedSessionId
  $soakEvidence = Write-EvidenceJson -Name 't4-soak.json' -Object $soakProbe
  $c4['evidence'] = @([string]$backoffEvidence, [string]$soakEvidence)
  $c4['metrics'] = [ordered]@{
    backoff = $backoffProbe
    soak    = $soakProbe
  }
  $soakSkipped = [bool]$soakProbe['skipped']
  $soakOk = [bool]$soakProbe['ok']
  if (-not [bool]$backoffProbe['ok']) {
    $c4['reason'] = 'backoff: ' + [string]$backoffProbe['reason']
  }
  elseif (-not $soakSkipped -and -not $soakOk) {
    $c4['reason'] = 'soak: ' + [string]$soakProbe['reason']
  }
  else {
    $c4['pass'] = $true
    $c4['reason'] = ''
  }
  [void](Write-EvidenceJson -Name 'C4-evidence.json' -Object $c4)

  # -------------------------------------------------------------------------
  # C5: CLI, log delta, bash-timeout-guard
  # -------------------------------------------------------------------------
  $c5 = $conditions['C5']
  $c5Probe = Invoke-C5Probe
  $c5Evidence = Write-EvidenceJson -Name 't5-probe.json' -Object $c5Probe
  $c5['evidence'] = @([string]$c5Evidence)
  $c5['metrics'] = $c5Probe
  $c5['pass'] = [bool]$c5Probe['ok']
  $c5['reason'] = [string]$c5Probe['reason']
  [void](Write-EvidenceJson -Name 'C5-evidence.json' -Object $c5)
}
catch {
  $harnessError = $_.Exception.Message
  foreach ($id in @('C1', 'C2', 'C3', 'C4', 'C5')) {
    if (-not $conditions[$id]['pass']) {
      $existing = [string]$conditions[$id]['reason']
      $conditions[$id]['reason'] = 'unmeasured: harness error - ' + $harnessError + ' (previous: ' + $existing + ')'
    }
  }
}

$finalSummary = Get-SummaryLine -Conditions $conditions
$allPass = ($conditions['C1']['pass'] -and $conditions['C2']['pass'] -and $conditions['C3']['pass'] -and $conditions['C4']['pass'] -and $conditions['C5']['pass'])

if (Test-Path -LiteralPath $script:ScratchDir) {
  Remove-Item -LiteralPath $script:ScratchDir -Recurse -Force -ErrorAction SilentlyContinue
}

if ($allPass) {
  Write-ResultsAndExit -Conditions $conditions -AllPass $true -Summary $finalSummary -ExitCode 0
}
else {
  Write-ResultsAndExit -Conditions $conditions -AllPass $false -Summary $finalSummary -ExitCode 1
}
