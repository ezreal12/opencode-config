#Requires -Version 5.1
<#
.SYNOPSIS
  External supervisor for OpenCode.

.DESCRIPTION
  Launches the argv recorded in session.json, and when the process crashes runs a
  bounded recovery cycle:
      PHASE1 (cleanup) -> backoff -> PHASE2 (relaunch same argv) -> PHASE3 (continue)

  A run is classified abnormal (recovery triggered) when any of these hold:
    - the process exit code is unreadable/null              -> reason=unknown_exit
    - the exit code is nonzero                              -> reason=nonzero_exit
    - stdout or stderr matches the crash signature regex    -> reason=crash_signature
    - exit code is 0 but the process lived < 5 seconds      -> reason=short_lived
      (TUI argv exits 0 immediately when stdin is at EOF)
  Only (exit 0 AND lifetime >= 5s AND clean output) is reason=clean_exit.

  External tooling only:
    - This script NEVER patches OpenCode source or ~/.opencode/bin/opencode.exe.
    - This script NEVER performs destructive maintenance itself. Cleanup is
      delegated to opencode-crash-cleanup.ps1 when it exists; otherwise a
      conservative inline fallback only archives the stderr log (no VACUUM, no
      session deletion, no killing of unrelated/live processes).

  Ordering guarantee: cleanup finishes BEFORE the relaunched process is spawned
  (PHASE1_END is written before PHASE2_START, and the spawn happens after
  PHASE2_START).

.PARAMETER ProjectDir
  Project root (required). STATE_DIR resolves to <ProjectDir>\.opencode\state\supervisor.

.PARAMETER SpecPath
  Path to session.json. Defaults to <STATE_DIR>\session.json.

.PARAMETER MaxRestarts
  Consecutive-crash threshold. Processing stops after this many consecutive crashes.
  Default 5.

.PARAMETER DryRun
  Print the resolved argv and planned phase sequence, then exit without spawning
  any process and without writing state/log files.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ProjectDir,

    [string]$SpecPath,

    [int]$MaxRestarts = 5,

    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Paths (contract)
# ---------------------------------------------------------------------------
$StateDir   = Join-Path $ProjectDir '.opencode\state\supervisor'
if ([string]::IsNullOrWhiteSpace($SpecPath)) {
    $SpecPath = Join-Path $StateDir 'session.json'
}
$LogPath     = Join-Path $StateDir 'supervisor.log'
$StdoutPath  = Join-Path $StateDir 'opencode.stdout.log'
$StderrPath  = Join-Path $StateDir 'opencode.stderr.log'
$ScriptDir   = $PSScriptRoot

# Crash stderr signature (matched case-insensitively).
$CrashPattern = 'Bun has crashed|Segmentation fault|panic\('

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
function Get-Iso8601 {
    return (Get-Date).ToString('o')
}

function Get-Prop {
    param(
        $Obj,
        [string]$Name,
        $Default = $null
    )
    if ($null -ne $Obj -and $Obj.PSObject.Properties[$Name]) {
        return $Obj.PSObject.Properties[$Name].Value
    }
    return $Default
}

function Ensure-StateDir {
    if (-not (Test-Path -LiteralPath $StateDir)) {
        New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
    }
}

function Format-LogFields {
    param([System.Collections.IDictionary]$Fields)
    if ($null -eq $Fields -or $Fields.Count -eq 0) { return '' }
    $parts = @()
    foreach ($k in $Fields.Keys) {
        $v = $Fields[$k]
        if ($null -eq $v) { $v = '' }
        $s = [string]$v
        $s = $s -replace '\r?\n', ' '
        $parts += ('{0}={1}' -f $k, $s)
    }
    return ('[' + ($parts -join ' ') + ']')
}

function Write-SupLog {
    param(
        [Parameter(Mandatory = $true)][string]$Token,
        [System.Collections.IDictionary]$Fields
    )
    Ensure-StateDir
    $line = '{0} {1}' -f (Get-Iso8601), $Token
    $f = Format-LogFields -Fields $Fields
    if ($f) { $line = $line + ' ' + $f }
    try {
        $enc = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::AppendAllText($LogPath, $line + "`r`n", $enc)
    } catch {
        Write-Warning ("supervisor.log write failed: {0}" -f $_.Exception.Message)
    }
}

function Get-FileTailText {
    param(
        [string]$Path,
        [int]$MaxBytes = 4096
    )
    if ([string]::IsNullOrWhiteSpace($Path) -or -not (Test-Path -LiteralPath $Path)) { return '' }
    try {
        $share = [System.IO.FileShare]::ReadWrite
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, $share)
        try {
            $len = $fs.Length
            $take = [int][Math]::Min([double]$len, [double]$MaxBytes)
            if ($take -le 0) { return '' }
            [void]$fs.Seek(-1 * [long]$take, [System.IO.SeekOrigin]::End)
            $buf = New-Object byte[] $take
            [void]$fs.Read($buf, 0, $take)
            return [System.Text.Encoding]::UTF8.GetString($buf)
        } finally {
            $fs.Dispose()
        }
    } catch {
        return ''
    }
}

# Windows CommandLineToArgvW-compatible quoting so argv tokens are preserved
# exactly (including --auto and tokens that contain spaces or quotes).
function ConvertTo-ArgString {
    param([string[]]$Argv)
    $sb = New-Object System.Text.StringBuilder
    foreach ($raw in $Argv) {
        $a = if ($null -eq $raw) { '' } else { [string]$raw }
        $needQuote = ($a.Length -eq 0) -or ($a -match '[\s"]')
        if (-not $needQuote) {
            [void]$sb.Append($a)
            [void]$sb.Append(' ')
            continue
        }
        [void]$sb.Append('"')
        $backslashes = 0
        foreach ($ch in $a.ToCharArray()) {
            if ($ch -eq '\') {
                $backslashes++
                continue
            }
            if ($ch -eq '"') {
                [void]$sb.Append([char]'\', [int](2 * $backslashes + 1))
                [void]$sb.Append('"')
                $backslashes = 0
                continue
            }
            if ($backslashes -gt 0) {
                [void]$sb.Append([char]'\', [int]$backslashes)
                $backslashes = 0
            }
            [void]$sb.Append($ch)
        }
        if ($backslashes -gt 0) {
            [void]$sb.Append([char]'\', [int](2 * $backslashes))
        }
        [void]$sb.Append('"')
        [void]$sb.Append(' ')
    }
    return $sb.ToString().TrimEnd()
}

function Resolve-OpenCodeExe {
    $candidates = @()
    if ($env:USERPROFILE) {
        $candidates += (Join-Path $env:USERPROFILE '.opencode\bin\opencode.exe')
    }
    if ($env:LOCALAPPDATA) {
        $candidates += (Join-Path $env:LOCALAPPDATA 'opencode\bin\opencode.exe')
    }
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }
    $cmd = Get-Command opencode -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    throw "opencode executable not found (looked for ~/.opencode/bin/opencode.exe and PATH)."
}

function Read-Spec {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "session spec not found: $Path"
    }
    $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($raw)) {
        throw "session spec is empty: $Path"
    }
    try {
        $obj = $raw | ConvertFrom-Json
    } catch {
        throw ("session spec is not valid JSON: {0}" -f $_.Exception.Message)
    }
    if ($null -eq $obj) { throw "session spec parsed to null" }

    $argvVal = Get-Prop -Obj $obj -Name 'argv' -Default $null
    $cwdVal  = Get-Prop -Obj $obj -Name 'cwd'  -Default $null
    $modeVal = Get-Prop -Obj $obj -Name 'mode' -Default $null

    if ($null -eq $argvVal -or -not ($argvVal -is [System.Array]) -or @($argvVal).Count -eq 0) {
        throw "session spec 'argv' must be a non-empty array"
    }
    if ([string]::IsNullOrWhiteSpace([string]$cwdVal)) {
        throw "session spec 'cwd' is required"
    }
    # `mode` may be omitted; Main infers run/tui from the argv `run` subcommand.
    # An explicit but unknown value is still rejected as a typo guard.
    $modeStr = [string]$modeVal
    if (-not [string]::IsNullOrWhiteSpace($modeStr) -and $modeStr -ne 'tui' -and $modeStr -ne 'run') {
        throw "session spec 'mode' must be 'tui' or 'run' (or omit it to infer from argv)"
    }
    return $obj
}

# Run a sibling helper script with an explicit hard timeout. Returns $true on a
# zero exit code, $false otherwise (timeout, non-zero, or failure to launch).
function Invoke-HelperScript {
    param(
        [string]$ScriptPath,
        [string[]]$ExtraArgs,
        [int]$TimeoutMs = 120000
    )
    if (-not (Test-Path -LiteralPath $ScriptPath)) { return $false }

    $tokens = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $ScriptPath)
    if ($ExtraArgs) { $tokens += $ExtraArgs }
    $argString = ConvertTo-ArgString -Argv $tokens

    try {
        $psExe = Join-Path $PSHOME 'powershell.exe'
        $p = Start-Process -FilePath $psExe -ArgumentList $argString -WindowStyle Hidden -PassThru
        if (-not $p.WaitForExit($TimeoutMs)) {
            try { $p.Kill() } catch { }
            return $false
        }
        return ($p.ExitCode -eq 0)
    } catch {
        return $false
    }
}

# Classify one finished run. The crash signature always wins, regardless of code.
function Get-RunVerdict {
    param(
        $ExitCode,
        [bool]$ExitKnown,
        [string]$StderrTail,
        [string]$StdoutTail,
        [double]$LifetimeSeconds
    )

    $combined = ''
    if (-not [string]::IsNullOrEmpty($StderrTail)) { $combined += $StderrTail }
    if (-not [string]::IsNullOrEmpty($StdoutTail)) { $combined += "`n" + $StdoutTail }

    # 1) Crash signature wins even when the exit code looks clean.
    if (-not [string]::IsNullOrEmpty($combined)) {
        $m = [regex]::Match($combined, $CrashPattern, [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        if ($m.Success) {
            return [pscustomobject]@{ Aborted = $true; Reason = 'crash_signature'; Signal = $m.Value; Class = 'crash'; ExitCode = $ExitCode }
        }
    }

    # 2) $null / unreadable exit code is NOT 0: record unknown and treat as a crash.
    if (-not $ExitKnown -or $null -eq $ExitCode) {
        return [pscustomobject]@{ Aborted = $true; Reason = 'unknown_exit'; Signal = 'unreadable'; Class = 'unknown'; ExitCode = $null }
    }

    # 3) Nonzero exit code.
    if ([int]$ExitCode -ne 0) {
        return [pscustomobject]@{ Aborted = $true; Reason = 'nonzero_exit'; Signal = 'exit_code'; Class = 'nonzero'; ExitCode = [int]$ExitCode }
    }

    # 4) exit 0 is only clean if the process actually lived. A sub-5s exit 0 is
    #    the stdin-EOF signature (TUI argv), not a real clean shutdown.
    if ($LifetimeSeconds -lt 5.0) {
        return [pscustomobject]@{ Aborted = $true; Reason = 'short_lived'; Signal = 'stdin_eof'; Class = 'short_lived'; ExitCode = 0 }
    }

    return [pscustomobject]@{ Aborted = $false; Reason = 'clean_exit'; Signal = ''; Class = 'clean'; ExitCode = 0 }
}

function Start-Child {
    param(
        [string]$Exe,
        [string]$ArgString,
        [string]$WorkingDir,
        [string]$StdoutFile,
        [string]$StderrFile,
        [string]$StdinPolicy = 'held'
    )
    $p = $null
    $outFs = $null
    $errFs = $null
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $Exe
        $psi.Arguments = $ArgString
        $psi.WorkingDirectory = $WorkingDir
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        # stdin policy is decided per mode. TUI keeps an open pipe (an inherited
        # EOF makes it exit 0 immediately - the round-1 bug). `run` MUST see EOF;
        # a held pipe keeps it alive after its work (round-2 f4/f5: no exit at
        # 20034ms; immediate exit once stdin is closed).
        $psi.RedirectStandardInput = $true

        $p = New-Object System.Diagnostics.Process
        $p.StartInfo = $psi
        if (-not $p.Start()) {
            throw 'Process.Start() returned false'
        }
        if ($StdinPolicy -eq 'closed') {
            try { $p.StandardInput.Close() } catch { }
        }
        $startedUtc = [datetime]::UtcNow

        # Async copy to files so a full stdout/stderr pipe can never deadlock.
        $outFs = [System.IO.File]::Open($StdoutFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $errFs = [System.IO.File]::Open($StderrFile, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
        $outTask = $p.StandardOutput.BaseStream.CopyToAsync($outFs)
        $errTask = $p.StandardError.BaseStream.CopyToAsync($errFs)

        return [pscustomobject]@{
            Started      = $true
            Process      = $p
            StartedUtc   = $startedUtc
            StdoutStream = $outFs
            StderrStream = $errFs
            StdoutTask   = $outTask
            StderrTask   = $errTask
            StdinHeld    = ($StdinPolicy -ne 'closed')
            StdinPolicy  = $StdinPolicy
            Error        = $null
        }
    } catch {
        if ($outFs) { try { $outFs.Dispose() } catch { } }
        if ($errFs) { try { $errFs.Dispose() } catch { } }
        if ($p) { try { $p.Dispose() } catch { } }
        return [pscustomobject]@{ Started = $false; Process = $null; Error = $_.Exception.Message }
    }
}

# Spawn one run (blocking), then classify from a real exit code.
function Invoke-OneRun {
    param(
        [string]$Exe,
        [string]$ArgString,
        [string]$WorkingDir,
        [string]$StdoutFile,
        [string]$StderrFile,
        [string]$StdinPolicy = 'held'
    )
    $launch = Start-Child -Exe $Exe -ArgString $ArgString -WorkingDir $WorkingDir -StdoutFile $StdoutFile -StderrFile $StderrFile -StdinPolicy $StdinPolicy
    if (-not $launch.Started) {
        $tail = ("launch_error: {0}" -f $launch.Error) + "`n" + (Get-FileTailText -Path $StderrFile)
        $v = [pscustomobject]@{ Aborted = $true; Reason = 'launch_failed'; Signal = 'launch'; Class = 'launch'; ExitCode = $null }
        return [pscustomobject]@{ ExitCode = $null; ExitKnown = $false; ProcessId = 0; StderrTail = $tail; StdoutTail = ''; LifetimeSeconds = 0.0; StdinHeld = ($StdinPolicy -ne 'closed'); StdinPolicy = $StdinPolicy; Verdict = $v }
    }

    $childPid = 0
    try { $childPid = [int]$launch.Process.Id } catch { }

    $exitCode = $null
    $exitKnown = $false
    try {
        # WaitForExit(ms) blocks until exit; only trust ExitCode after HasExited.
        [void]$launch.Process.WaitForExit([int]::MaxValue)
        try { [void]$launch.StdoutTask.Wait(10000) } catch { }
        try { [void]$launch.StderrTask.Wait(10000) } catch { }
        if ($launch.Process.HasExited) {
            $raw = $launch.Process.ExitCode
            if ($null -ne $raw) { $exitCode = [int]$raw; $exitKnown = $true }
        }
    } catch { }

    $lifetimeSec = [Math]::Round((([datetime]::UtcNow) - $launch.StartedUtc).TotalSeconds, 3)
    if ($lifetimeSec -lt 0) { $lifetimeSec = 0.0 }

    try { if ($launch.StdoutStream) { $launch.StdoutStream.Dispose() } } catch { }
    try { if ($launch.StderrStream) { $launch.StderrStream.Dispose() } } catch { }
    try { $launch.Process.Dispose() } catch { }

    $stderrTail = Get-FileTailText -Path $StderrFile
    $stdoutTail = Get-FileTailText -Path $StdoutFile
    $verdict = Get-RunVerdict -ExitCode $exitCode -ExitKnown $exitKnown -StderrTail $stderrTail -StdoutTail $stdoutTail -LifetimeSeconds $lifetimeSec
    return [pscustomobject]@{ ExitCode = $exitCode; ExitKnown = $exitKnown; ProcessId = $childPid; StderrTail = $stderrTail; StdoutTail = $stdoutTail; LifetimeSeconds = $lifetimeSec; StdinHeld = [bool]$launch.StdinHeld; StdinPolicy = [string]$launch.StdinPolicy; Verdict = $verdict }
}

function Write-CrashFile {
    param(
        $Spec,
        [int]$Attempt,
        $ExitCode,
        $Verdict,
        [string]$StdoutTail,
        [string]$StderrTail,
        [bool]$ExitKnown = $true,
        [double]$LifetimeSeconds = 0,
        [bool]$StdinHeld = $false
    )
    Ensure-StateDir
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $path = Join-Path $StateDir ("crash-{0}.json" -f $stamp)
    $n = 1
    while (Test-Path -LiteralPath $path) {
        $path = Join-Path $StateDir ("crash-{0}-{1}.json" -f $stamp, $n)
        $n++
    }

    $obj = [ordered]@{
        schema     = 'opencode-supervisor/crash@1'
        timestamp  = (Get-Iso8601)
        attempt    = $Attempt
        projectDir = $ProjectDir
        cwd        = [string](Get-Prop -Obj $Spec -Name 'cwd' -Default '')
        mode       = [string](Get-Prop -Obj $Spec -Name 'mode' -Default '')
        auto       = [bool](Get-Prop -Obj $Spec -Name 'auto' -Default $false)
        sessionId  = [string](Get-Prop -Obj $Spec -Name 'sessionId' -Default '')
        argv       = @(Get-Prop -Obj $Spec -Name 'argv' -Default @())
        exitCode   = $ExitCode
        exitKnown  = $ExitKnown
        lifetimeSec = $LifetimeSeconds
        stdinHeld  = $StdinHeld
        classification = [string]$Verdict.Class
        abnormal   = [bool]$Verdict.Aborted
        reason     = [string]$Verdict.Reason
        signal     = [string]$Verdict.Signal
        stderrTail = $StderrTail
        stdoutTail = $StdoutTail
    }

    try {
        $json = $obj | ConvertTo-Json -Depth 6
        $enc = New-Object System.Text.UTF8Encoding($false)
        [System.IO.File]::WriteAllText($path, $json, $enc)
    } catch {
        Write-Warning ("crash file write failed: {0}" -f $_.Exception.Message)
    }
    return $path
}

function Invoke-Phase1Cleanup {
    param(
        [int]$Attempt,
        [int]$DeadPid
    )
    Write-SupLog -Token 'PHASE1_BEGIN' -Fields ([ordered]@{ attempt = $Attempt; deadPid = $DeadPid })

    $cleanup = Join-Path $ScriptDir 'opencode-crash-cleanup.ps1'
    $timeoutMs = 120000
    if (Test-Path -LiteralPath $cleanup) {
        $ok = Invoke-HelperScript -ScriptPath $cleanup `
            -ExtraArgs @('-DeadPid', [string]$DeadPid, '-ProjectDir', $ProjectDir, '-StateDir', $StateDir) `
            -TimeoutMs $timeoutMs
        Write-SupLog -Token 'PHASE1_END' -Fields ([ordered]@{ attempt = $Attempt; via = 'external'; ok = $ok; timeoutMs = $timeoutMs })
        return
    }

    # Conservative inline fallback: archive the crash stderr so the next run's
    # log is distinguishable. Nothing destructive (no delete, no VACUUM, no kill).
    try {
        if ((Test-Path -LiteralPath $StderrPath) -and ((Get-Item -LiteralPath $StderrPath).Length -gt 0)) {
            $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
            $arch = Join-Path $StateDir ("stderr-{0}-{1}.log" -f $stamp, $Attempt)
            Copy-Item -LiteralPath $StderrPath -Destination $arch -Force -ErrorAction SilentlyContinue
        }
    } catch { }
    Write-SupLog -Token 'PHASE1_END' -Fields ([ordered]@{ attempt = $Attempt; via = 'inline' })
}

function Invoke-Phase3Continue {
    param(
        [int]$Attempt,
        [string]$SessionId,
        [string]$Mode
    )
    Write-SupLog -Token 'PHASE3_START' -Fields ([ordered]@{ attempt = $Attempt; sessionId = $SessionId; mode = $Mode })

    $continue = Join-Path $ScriptDir 'opencode-continue.ps1'
    $timeoutMs = 120000
    if (Test-Path -LiteralPath $continue) {
        $ok = Invoke-HelperScript -ScriptPath $continue `
            -ExtraArgs @('-SessionId', $SessionId, '-ProjectDir', $ProjectDir, '-Mode', $Mode, '-StateDir', $StateDir) `
            -TimeoutMs $timeoutMs
        Write-SupLog -Token 'PHASE3_END' -Fields ([ordered]@{ attempt = $Attempt; via = 'external'; ok = $ok; timeoutMs = $timeoutMs })
        return
    }
    Write-SupLog -Token 'PHASE3_END' -Fields ([ordered]@{ attempt = $Attempt; via = 'inline' })
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
try {
    $spec = Read-Spec -Path $SpecPath

    $argv = @()
    foreach ($t in @(Get-Prop -Obj $spec -Name 'argv' -Default @())) { $argv += [string]$t }
    $argvString = ConvertTo-ArgString -Argv $argv
    $exe = Resolve-OpenCodeExe
    $cwd = [string](Get-Prop -Obj $spec -Name 'cwd' -Default '')

    if ([string]::IsNullOrWhiteSpace($cwd)) { throw "session spec 'cwd' is empty" }
    # NOTE: OpenCode resolves a relative cwd itself; a relative value is allowed.
    $autoVal    = [bool](Get-Prop -Obj $spec -Name 'auto' -Default $false)
    $modeVal    = [string](Get-Prop -Obj $spec -Name 'mode' -Default '')
    $sessionVal = [string](Get-Prop -Obj $spec -Name 'sessionId' -Default '')
    $hasAuto    = ($argv -contains '--auto')
    # stdin policy: `run` is non-interactive and must receive EOF; a held pipe
    # keeps it alive after its work (round-2 f4/f5). TUI keeps the pipe open.
    $hasRunSub = ($argv -contains 'run')
    $effectiveMode = if ($hasRunSub -or ($modeVal -eq 'run')) { 'run' } else { 'tui' }
    $stdinPolicy = if ($effectiveMode -eq 'run') { 'closed' } else { 'held' }

    if ($DryRun) {
        Write-Output '=== opencode-supervisor DryRun ==='
        Write-Output ("ProjectDir    : {0}" -f $ProjectDir)
        Write-Output ("StateDir      : {0}" -f $StateDir)
        Write-Output ("SpecPath      : {0}" -f $SpecPath)
        Write-Output ("Exe           : {0}" -f $exe)
        Write-Output ("cwd           : {0}" -f $cwd)
        Write-Output ("mode          : {0}  auto={1}  autoFlagPresent={2}  sessionId={3}" -f $modeVal, $autoVal, $hasAuto, $sessionVal)
        Write-Output ("stdinPolicy   : {0}  resolvedMode={1}" -f $stdinPolicy, $effectiveMode)
        Write-Output ("argv tokens   : {0}" -f ($argv -join ' | '))
        Write-Output ("argv command  : {0} {1}" -f $exe, $argvString)
        Write-Output ("maxCrashes    : {0}" -f $MaxRestarts)
        Write-Output 'Planned phase sequence per crash:'
        Write-Output '  CRASH_DETECTED -> crash-<ts>.json -> PHASE1_BEGIN -> cleanup -> PHASE1_END -> RETRY_BACKOFF -> PHASE2_START -> (relaunch same argv) -> PHASE3_START -> continue -> PHASE3_END'
        Write-Output 'Outer loop:'
        Write-Output '  launch -> wait exit -> STOP(clean_exit) when exit==0 and stderr clean, else crash recovery -> repeat until consecutive crashes reach maxCrashes'
        for ($a = 1; $a -le $MaxRestarts; $a++) {
            $d = [int][Math]::Min(60000.0, 2000.0 * [Math]::Pow(2.0, [double]($a - 1)))
            Write-Output ("  crash #{0} -> backoff {1} ms" -f $a, $d)
        }
        Write-Output 'DryRun: no process spawned, no state or log files written.'
        return
    }

    Ensure-StateDir
    Write-SupLog -Token 'STDIN_POLICY' -Fields ([ordered]@{ stdinPolicy = $stdinPolicy; mode = $effectiveMode })

    $consecutiveCrashes = 0
    $runCount = 0

    # Initial launch (not a PHASE2 relaunch; no phase marker is emitted here).
    $runCount++
    $run = Invoke-OneRun -Exe $exe -ArgString $argvString -WorkingDir $cwd -StdoutFile $StdoutPath -StderrFile $StderrPath -StdinPolicy $stdinPolicy

    while ($true) {
        if (-not $run.Verdict.Aborted) {
            Write-SupLog -Token 'STOP' -Fields ([ordered]@{ reason = 'clean_exit'; runs = $runCount; lastExit = $run.ExitCode; lifetimeSec = $run.LifetimeSeconds })
            break
        }

        # Abnormal exit.
        $consecutiveCrashes++
        $deadPid = [int]$run.ProcessId
        Write-SupLog -Token 'CRASH_DETECTED' -Fields ([ordered]@{
            attempt        = $consecutiveCrashes
            exitCode       = $(if ($run.ExitKnown -and $null -ne $run.ExitCode) { [string][int]$run.ExitCode } else { 'unknown' })
            exitKnown      = [bool]$run.ExitKnown
            classification = [string]$run.Verdict.Class
            reason         = [string]$run.Verdict.Reason
            signal         = [string]$run.Verdict.Signal
            lifetimeSec    = $run.LifetimeSeconds
            stdinHeld      = [bool]$run.StdinHeld
            stdinPolicy    = [string]$run.StdinPolicy
            deadPid        = $deadPid
            runs           = $runCount
        })

        $stdoutTail = Get-FileTailText -Path $StdoutPath
        [void](Write-CrashFile -Spec $spec -Attempt $consecutiveCrashes -ExitCode $run.ExitCode -Verdict $run.Verdict -StdoutTail $stdoutTail -StderrTail $run.StderrTail -ExitKnown $run.ExitKnown -LifetimeSeconds $run.LifetimeSeconds -StdinHeld $run.StdinHeld)

        if ($consecutiveCrashes -ge $MaxRestarts) {
            Write-SupLog -Token 'STOP' -Fields ([ordered]@{ reason = 'max_consecutive_crashes'; crashes = $consecutiveCrashes; max = $MaxRestarts })
            break
        }

        # PHASE1: cleanup must finish before any new process is started.
        Invoke-Phase1Cleanup -Attempt $consecutiveCrashes -DeadPid $deadPid

        # Backoff: delayMs = min(60000, 2000 * 2^(attempt-1)).
        $delayMs = [int][Math]::Min(60000.0, 2000.0 * [Math]::Pow(2.0, [double]($consecutiveCrashes - 1)))
        Write-SupLog -Token 'RETRY_BACKOFF' -Fields ([ordered]@{ attempt = $consecutiveCrashes; delayMs = $delayMs })
        Start-Sleep -Milliseconds $delayMs

        # PHASE2: relaunch the SAME argv. PHASE1_END was already written above,
        # so cleanup is guaranteed to have finished before this spawn.
        Write-SupLog -Token 'PHASE2_START' -Fields ([ordered]@{ attempt = $consecutiveCrashes; delayMs = $delayMs })
        $runCount++
        $run = Invoke-OneRun -Exe $exe -ArgString $argvString -WorkingDir $cwd -StdoutFile $StdoutPath -StderrFile $StderrPath -StdinPolicy $stdinPolicy

        # PHASE3: continue/resume the session (external script when present).
        Invoke-Phase3Continue -Attempt $consecutiveCrashes -SessionId $sessionVal -Mode $modeVal
    }
}
catch {
    try {
        Write-SupLog -Token 'STOP' -Fields ([ordered]@{ reason = 'supervisor_error'; error = $_.Exception.Message })
    } catch { }
    Write-Error $_
    exit 1
}
