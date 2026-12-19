#Requires -Version 5.1
<#
  opencode-continue.ps1
  Owner: worker W2 (run vtl-20261123-150713)

  Resume an interrupted OpenCode session after the supervisor detected a crash.
  Two injection paths:
    run : opencode run -s <SessionId> --auto "<PromptText>"
          launched with cwd = -ProjectDir, stdout/stderr redirected to
          <StateDir>\continue.out.log and <StateDir>\continue.err.log.
          If the CLI rejects the argument combination it exits non-zero within
          -StartupTimeoutSec; that exit code is returned.
    tui : tmux new-session -d -s <sessionName> -c <ProjectDir> "opencode -s <SessionId> --auto"
          then tmux send-keys -t <sessionName> "<PromptText>" Enter.
          Exit 3 when tmux is not installed.

  Every attempt logs PHASE3_START and PHASE3_END to <StateDir>\supervisor.log as
  "<ISO8601> <TOKEN> [k=v ...]" with mode=<mode> and sessionId=<id>.

  Exit codes:
    0  started OK (run: process still running, or finished 0 inside the startup window)
    1  unexpected error
    3  tui requested but tmux is not available
    4  opencode executable not found
    n  run: the CLI exited with code n inside the startup window (argument rejection)
   124 tmux step exceeded its explicit timeout

  This script only builds and starts commands. It never prompts interactively.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$SessionId,
  [Parameter(Mandatory = $true)][string]$ProjectDir,
  [Parameter(Mandatory = $true)][ValidateSet('tui', 'run')][string]$Mode,
  [string]$StateDir = 'C:\Users\<user>\Desktop\work\project\.opencode\state\supervisor',
  [string]$PromptText = 'Continue from the last checkpoint. The previous turn was interrupted by a crash. Read .opencode/state/supervisor/checkpoint.json and resume the task without repeating completed work.',
  [switch]$DryRun,
  [int]$StartupTimeoutSec = 20
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:StateDir = $StateDir
$script:LogPath  = Join-Path $StateDir 'supervisor.log'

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
    Write-Host $line
  }
  catch {
    Write-Host ('LOG_FAIL ' + $_.Exception.Message)
  }
}

function ConvertTo-ArgToken {
  param([string]$Value)
  if ($null -eq $Value) { return '""' }
  if ($Value.Length -eq 0) { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = [regex]::Replace($Value, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Join-Argv {
  param([string[]]$Argv)
  return (($Argv | ForEach-Object { ConvertTo-ArgToken $_ }) -join ' ')
}

function Get-SessionName {
  param([string]$Id)
  $safe = ($Id -replace '[^A-Za-z0-9_-]', '')
  if ($safe.Length -eq 0) { $safe = 'session' }
  if ($safe.Length -gt 32) { $safe = $safe.Substring(0, 32) }
  return 'oc-cont-' + $safe
}

function Invoke-ChildWithTimeout {
  param(
    [string]$Exe,
    [string[]]$Argv,
    [int]$TimeoutMs
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.Arguments = Join-Argv -Argv $Argv
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true

  $proc = New-Object System.Diagnostics.Process
  $proc.StartInfo = $psi
  [void]$proc.Start()
  $proc.StandardInput.Close()

  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  $finished = $proc.WaitForExit($TimeoutMs)

  if (-not $finished) {
    try { $proc.Kill() } catch { }
    return [pscustomobject]@{ ExitCode = 124; TimedOut = $true; StdOut = ''; StdErr = 'timeout' }
  }

  $null = $stdoutTask.Wait(2000)
  $null = $stderrTask.Wait(2000)
  $outText = if ($stdoutTask.IsCompleted) { $stdoutTask.Result } else { '' }
  $errText = if ($stderrTask.IsCompleted) { $stderrTask.Result } else { '' }
  return [pscustomobject]@{ ExitCode = $proc.ExitCode; TimedOut = $false; StdOut = $outText; StdErr = $errText }
}

function Resolve-Opencode {
  $cmd = Get-Command -Name 'opencode' -ErrorAction SilentlyContinue
  if (-not $cmd) { return $null }
  return $cmd.Source
}

try {
  if (-not (Test-Path -LiteralPath $StateDir)) {
    New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
  }
  $dry = [bool]$DryRun.IsPresent
  $promptChars = $PromptText.Length

  if ($Mode -eq 'run') {
    $baseArgv = @('run', '-s', $SessionId, '--auto', $PromptText)
    $launchArgs = Join-Argv -Argv $baseArgv
    $displayArgv = 'opencode ' + $launchArgs

    Write-SupLog -Token 'PHASE3_START' -KeyValues @{
      mode = 'run'; sessionId = $SessionId; promptChars = $promptChars
      argv = $displayArgv; cwd = $ProjectDir; dryRun = $dry
    }

    $exe = Resolve-Opencode
    if (-not $exe) {
      Write-SupLog -Token 'PHASE3_END' -KeyValues @{
        mode = 'run'; sessionId = $SessionId; exitCode = 4
        error = 'opencode-not-found'; argv = $displayArgv
      }
      exit 4
    }
    $launchFile = $exe
    if ($exe -match '\.(cmd|bat)$') {
      $launchFile = $env:ComSpec
      $launchArgs = '/c ""' + $exe + '" ' + $launchArgs + '"'
    }

    if ($dry) {
      Write-SupLog -Token 'PHASE3_END' -KeyValues @{
        mode = 'run'; sessionId = $SessionId; exitCode = 0; dryRun = $true; argv = $displayArgv
      }
      exit 0
    }

    $outLog = Join-Path $StateDir 'continue.out.log'
    $errLog = Join-Path $StateDir 'continue.err.log'
    $startParams = @{
      FilePath               = $launchFile
      ArgumentList           = $launchArgs
      WorkingDirectory       = $ProjectDir
      RedirectStandardOutput = $outLog
      RedirectStandardError  = $errLog
      PassThru               = $true
    }
    $proc = Start-Process @startParams

    $timeoutMs = [Math]::Max(1, $StartupTimeoutSec) * 1000
    $exited = $proc.WaitForExit($timeoutMs)

    if ($exited) {
      $code = $proc.ExitCode
      if ($code -eq 0) {
        Write-SupLog -Token 'PHASE3_END' -KeyValues @{
          mode = 'run'; sessionId = $SessionId; exitCode = 0
          stdout = $outLog; stderr = $errLog; finishedInStartupWindow = $true
        }
        exit 0
      }
      Write-SupLog -Token 'PHASE3_END' -KeyValues @{
        mode = 'run'; sessionId = $SessionId; exitCode = $code
        stdout = $outLog; stderr = $errLog; rejected = $true; argv = $displayArgv
      }
      exit $code
    }

    Write-SupLog -Token 'PHASE3_END' -KeyValues @{
      mode = 'run'; sessionId = $SessionId; exitCode = 0; pid = $proc.Id
      stdout = $outLog; stderr = $errLog; stillRunning = $true
    }
    exit 0
  }

  # Mode = tui
  $sessionName = Get-SessionName -Id $SessionId
  $innerCommand = 'opencode -s ' + $SessionId + ' --auto'
  $newSessionArgv = @('new-session', '-d', '-s', $sessionName, '-c', $ProjectDir, $innerCommand)
  $sendKeysArgv = @('send-keys', '-t', $sessionName, $PromptText, 'Enter')
  $displayArgv = 'tmux ' + (Join-Argv -Argv $newSessionArgv) + ' ; tmux ' + (Join-Argv -Argv $sendKeysArgv)

  Write-SupLog -Token 'PHASE3_START' -KeyValues @{
    mode = 'tui'; sessionId = $SessionId; promptChars = $promptChars
    tmuxSession = $sessionName; argv = $displayArgv; cwd = $ProjectDir; dryRun = $dry
  }

  $tmux = Get-Command -Name 'tmux' -ErrorAction SilentlyContinue
  if (-not $tmux) {
    Write-SupLog -Token 'PHASE3_END' -KeyValues @{
      mode = 'tui'; sessionId = $SessionId; exitCode = 3
      error = 'tmux-not-available'; tmuxSession = $sessionName
    }
    Write-Host 'tmux is not available; install tmux (Windows: winget install arndawg.tmux-windows) for tui mode.'
    exit 3
  }
  $tmuxExe = $tmux.Source

  if ($dry) {
    Write-SupLog -Token 'PHASE3_END' -KeyValues @{
      mode = 'tui'; sessionId = $SessionId; exitCode = 0; dryRun = $true; tmuxSession = $sessionName
    }
    exit 0
  }

  $r1 = Invoke-ChildWithTimeout -Exe $tmuxExe -Argv $newSessionArgv -TimeoutMs 15000
  if ($r1.ExitCode -ne 0) {
    Write-SupLog -Token 'PHASE3_END' -KeyValues @{
      mode = 'tui'; sessionId = $SessionId; exitCode = $r1.ExitCode
      step = 'new-session'; stderr = $r1.StdErr; tmuxSession = $sessionName
    }
    exit $r1.ExitCode
  }

  $r2 = Invoke-ChildWithTimeout -Exe $tmuxExe -Argv $sendKeysArgv -TimeoutMs 15000
  if ($r2.ExitCode -ne 0) {
    Write-SupLog -Token 'PHASE3_END' -KeyValues @{
      mode = 'tui'; sessionId = $SessionId; exitCode = $r2.ExitCode
      step = 'send-keys'; stderr = $r2.StdErr; tmuxSession = $sessionName
    }
    exit $r2.ExitCode
  }

  Write-SupLog -Token 'PHASE3_END' -KeyValues @{
    mode = 'tui'; sessionId = $SessionId; exitCode = 0; tmuxSession = $sessionName; injected = $true
  }
  exit 0
}
catch {
  Write-SupLog -Token 'PHASE3_END' -KeyValues @{
    mode = $Mode; sessionId = $SessionId; exitCode = 1; error = $_.Exception.Message
  }
  exit 1
}
