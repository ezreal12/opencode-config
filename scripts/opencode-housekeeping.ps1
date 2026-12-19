#Requires -Version 5.1
<#
.SYNOPSIS
    OpenCode housekeeping: prune old sessions, trim tool-output, rotate log, report sizes.

.DESCRIPTION
    Safe-by-default maintenance for an OpenCode installation whose session DB is ~35 GB.

    Steps
      1. `opencode session list` -> parse session ids + last-updated age defensively.
      2. `opencode session delete <id>` for sessions older than -MaxAgeDays.
         -WhatIf            -> print ids, change nothing.
         without confirm    -> refuse, exit 0, change nothing (env OPENCODE_HOUSEKEEPING_CONFIRM=1).
      3. `opencode db "VACUUM"` ONLY when -EnableVacuum is passed (DB is ~35 GB).
      4. Trim %USERPROFILE%\.local\share\opencode\tool-output to the newest 200 files;
         rotate log\opencode.log to opencode.log.<yyyyMMdd-HHmmss> when > 500 MB (never delete).
      5. Report before/after byte sizes and append one PHASE1_END line to supervisor.log.

    Nothing destructive runs by accident: every destructive step needs an explicit opt-in.

.PARAMETER MaxAgeDays
    Sessions whose last update is older than this many days become deletion candidates.

.PARAMETER EnableVacuum
    Opt in to `opencode db "VACUUM"`. Without it VACUUM never runs.

.PARAMETER WhatIf
    Print every planned action and change nothing.

.PARAMETER StateDir
    Directory that receives supervisor.log.

.PARAMETER OpencodeExe
    Path to the opencode launcher. Never modified by this script.
#>
[CmdletBinding()]
param(
    [ValidateRange(0, 36500)]
    [int]$MaxAgeDays = 14,

    [switch]$EnableVacuum,

    [switch]$WhatIf,

    [string]$StateDir = 'C:\Users\<user>\Desktop\work\project\.opencode\state\supervisor',

    [string]$OpencodeExe = 'C:\Users\<user>\.opencode\bin\opencode.exe'
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------
$script:ShareRoot      = Join-Path $env:USERPROFILE '.local\share\opencode'
$script:ToolOutputDir   = Join-Path $script:ShareRoot 'tool-output'
$script:SnapshotDir     = Join-Path $script:ShareRoot 'snapshot'
$script:LogDir          = Join-Path $script:ShareRoot 'log'
$script:LogFile         = Join-Path $script:LogDir 'opencode.log'
$script:DbPath          = Join-Path $script:ShareRoot 'opencode.db'
$script:SupervisorLog   = Join-Path $StateDir 'supervisor.log'
$script:KeepNewestFiles = 200
$script:LogRotateBytes  = 500MB

$script:Summary = [ordered]@{
    status              = 'ok'
    whatif              = [bool]$WhatIf
    max_age_days        = $MaxAgeDays
    sessions_listed     = 0
    sessions_dated      = 0
    sessions_unknown    = 0
    delete_candidates   = 0
    deleted             = 0
    delete_failed       = 0
    vacuum              = 'skipped'
    vacuum_seconds      = 0
    tool_output_before  = [long]0
    tool_output_after   = [long]0
    tool_output_files   = 0
    tool_output_removed = 0
    snapshot_before     = [long]0
    snapshot_after      = [long]0
    db_before           = [long]0
    db_after            = [long]0
    log_rotated_to      = ''
}

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
function Write-Step {
    param([string]$Message)
    Write-Output ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $Message)
}

function Write-Dry {
    param([string]$Message)
    Write-Output ("[WHATIF] {0}" -f $Message)
}

function New-ProcessStartInfo {
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$Arguments
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName               = $FilePath
    $psi.Arguments              = ($Arguments -join ' ')
    $psi.UseShellExecute        = $false
    $psi.CreateNoWindow         = $true
    $psi.RedirectStandardInput  = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError  = $true
    return $psi
}

function Invoke-External {
    <#
        Runs an external process with a hard timeout. stdin is closed immediately so an
        interactive prompt cannot hang the caller. Returns an object with ExitCode,
        StdOut, StdErr and TimedOut.
    #>
    param(
        [Parameter(Mandatory)][string]$FilePath,
        [Parameter(Mandatory)][string[]]$Arguments,
        [int]$TimeoutMs = 120000
    )

    $result = [pscustomobject]@{
        ExitCode = $null
        StdOut   = ''
        StdErr   = ''
        TimedOut = $false
    }

    if (-not (Test-Path -LiteralPath $FilePath)) {
        $result.StdErr = "executable not found: $FilePath"
        $result.ExitCode = -1
        return $result
    }

    $proc = $null
    try {
        $psi  = New-ProcessStartInfo -FilePath $FilePath -Arguments $Arguments
        $proc = [System.Diagnostics.Process]::Start($psi)
        try { $proc.StandardInput.Close() } catch { }

        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()

        if (-not $proc.WaitForExit($TimeoutMs)) {
            $result.TimedOut = $true
            try { $proc.Kill() } catch { }
            [void]$proc.WaitForExit(5000)
        }

        try { $result.StdOut = $outTask.GetAwaiter().GetResult() } catch { $result.StdOut = '' }
        try { $result.StdErr = $errTask.GetAwaiter().GetResult() } catch { $result.StdErr = '' }

        if ($result.TimedOut) {
            $result.ExitCode = -2
            $result.StdErr  += "`n[timeout] exceeded ${TimeoutMs}ms"
        }
        else {
            $result.ExitCode = $proc.ExitCode
        }
    }
    catch {
        $result.ExitCode = -1
        $result.StdErr  += "`n[launch-error] $($_.Exception.Message)"
    }
    finally {
        if ($null -ne $proc) { $proc.Dispose() }
    }
    return $result
}

function Get-DirBytes {
    param([Parameter(Mandatory)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return [long]0 }
    try {
        $sum = (Get-ChildItem -LiteralPath $Path -Recurse -File -Force -ErrorAction SilentlyContinue |
                Measure-Object -Property Length -Sum).Sum
        if ($null -eq $sum) { return [long]0 }
        return [long]$sum
    }
    catch { return [long]0 }
}

function Get-FileBytes {
    param([Parameter(Mandatory)][string]$Path)
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return [long]0 }
        $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if ($item.PSIsContainer) { return [long]0 }
        return [long]$item.Length
    }
    catch { return [long]0 }
}

function Convert-Size {
    param([long]$Bytes)
    if ($Bytes -ge 1GB) { return ('{0:N2} GB' -f ($Bytes / 1GB)) }
    if ($Bytes -ge 1MB) { return ('{0:N2} MB' -f ($Bytes / 1MB)) }
    if ($Bytes -ge 1KB) { return ('{0:N2} KB' -f ($Bytes / 1KB)) }
    return ("$Bytes B")
}

function Resolve-SessionUpdated {
    <#
        Best-effort age resolution from one `session list` row.
        Returns a [datetime] when confident, otherwise $null.
        The Updated column is locale dependent, so we take the LAST date-like token on
        the row (the column is right-most); a bare HH:mm is read as "today".
        Anything ambiguous returns $null and the row is never a delete candidate.
    #>
    param([Parameter(Mandatory)][AllowEmptyString()][string]$Line)

    $now = Get-Date
    $text = $Line

    $dateMatches = [regex]::Matches(
        $text,
        '(?<y>\d{4})\s*[-./]\s*(?<m>\d{1,2})\s*[-./]\s*(?<d>\d{1,2})'
    )
    if ($dateMatches.Count -gt 0) {
        $m = $dateMatches[$dateMatches.Count - 1]
        $y = [int]$m.Groups['y'].Value
        $mo = [int]$m.Groups['m'].Value
        $d = [int]$m.Groups['d'].Value
        if ($y -ge 2000 -and $y -le 2100 -and $mo -ge 1 -and $mo -le 12 -and $d -ge 1 -and $d -le 31) {
            try {
                return (Get-Date -Year $y -Month $mo -Day $d -Hour 0 -Minute 0 -Second 0)
            }
            catch { }
        }
    }

    $timeMatches = [regex]::Matches($text, '(?<h>\d{1,2}):(?<mi>\d{2})\b')
    if ($timeMatches.Count -gt 0) {
        $t = $timeMatches[$timeMatches.Count - 1]
        $h  = [int]$t.Groups['h'].Value
        $mi = [int]$t.Groups['mi'].Value
        if ($h -ge 0 -and $h -le 23 -and $mi -ge 0 -and $mi -le 59) {
            return (Get-Date -Year $now.Year -Month $now.Month -Day $now.Day -Hour $h -Minute $mi -Second 0)
        }
    }

    return $null
}

function Get-SessionRows {
    <#
        Parse `opencode session list` defensively. The only thing we trust is that a
        session id starts with "ses_". If zero ids are found we report and continue.
    #>
    param([Parameter(Mandatory)][AllowEmptyString()][string]$RawOutput)

    $rows = New-Object System.Collections.Generic.List[object]
    foreach ($line in ($RawOutput -split "`r?`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $idMatch = [regex]::Match($line, '(?<![A-Za-z0-9_])(?<id>ses_[A-Za-z0-9]{8,})')
        if (-not $idMatch.Success) { continue }

        $id      = $idMatch.Groups['id'].Value
        $updated = Resolve-SessionUpdated -Line $line
        $rows.Add([pscustomobject]@{
            Id         = $id
            Updated    = $updated
            UpdatedRaw = $line.Trim()
        })
    }
    return $rows
}

function Append-SupervisorLog {
    param([Parameter(Mandatory)][string]$Leaf)
    try {
        if (-not (Test-Path -LiteralPath $StateDir)) {
            New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
        }
        Add-Content -LiteralPath $script:SupervisorLog -Value $Leaf -Encoding UTF8 -ErrorAction Stop
    }
    catch {
        Write-Output ("[WARN] could not append supervisor.log: {0}" -f $_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Step 0 - preflight (read-only)
# ---------------------------------------------------------------------------
Write-Step ("housekeeping start  max_age_days={0} whatif={1} vacuum={2}" -f $MaxAgeDays, $WhatIf, $EnableVacuum)

if (-not (Test-Path -LiteralPath $OpencodeExe)) {
    $script:Summary.status = 'error'
    Write-Output ("[ERROR] opencode executable not found: {0}" -f $OpencodeExe)
    $line = "PHASE1_END token=HOUSEKEEPING_DONE status=error reason=opencode_exe_missing"
    Append-SupervisorLog -Leaf ("{0} {1}" -f (Get-Date -Format 'o'), $line)
    exit 1
}

$script:Summary.tool_output_before = Get-DirBytes  -Path $script:ToolOutputDir
$script:Summary.snapshot_before    = Get-DirBytes  -Path $script:SnapshotDir
$script:Summary.db_before          = Get-FileBytes -Path $script:DbPath

Write-Step ("before: tool-output={0} snapshot={1} db={2}" -f `
    (Convert-Size $script:Summary.tool_output_before), `
    (Convert-Size $script:Summary.snapshot_before), `
    (Convert-Size $script:Summary.db_before))

# ---------------------------------------------------------------------------
# Step 1 - list sessions
# ---------------------------------------------------------------------------
$listResult = Invoke-External -FilePath $OpencodeExe -Arguments @('session', 'list') -TimeoutMs 180000
$sessionRows = @()
if ($listResult.ExitCode -ne 0) {
    $script:Summary.status = 'partial'
    Write-Output ("[WARN] 'session list' failed (exit={0} timedout={1}); skipping prune." -f $listResult.ExitCode, $listResult.TimedOut)
    if ($listResult.StdErr) { Write-Output ("[WARN] stderr: {0}" -f $listResult.StdErr.Trim()) }
}
else {
    try {
        $sessionRows = @(Get-SessionRows -RawOutput $listResult.StdOut)
    }
    catch {
        $script:Summary.status = 'partial'
        Write-Output ("[WARN] session list parsing failed: {0}; skipping prune." -f $_.Exception.Message)
        $sessionRows = @()
    }
}

$script:Summary.sessions_listed = $sessionRows.Count

if ($listResult.ExitCode -eq 0 -and $sessionRows.Count -eq 0) {
    $script:Summary.status = 'partial'
    Write-Output '[WARN] no session ids could be parsed from `opencode session list`; skipping prune.'
}

# ---------------------------------------------------------------------------
# Step 2 - delete stale sessions (two safety gates)
# ---------------------------------------------------------------------------
$cutoff = (Get-Date).AddDays(-1 * $MaxAgeDays)
$candidates = New-Object System.Collections.Generic.List[object]

foreach ($row in $sessionRows) {
    if ($null -eq $row.Updated) {
        $script:Summary.sessions_unknown++
        continue
    }
    $script:Summary.sessions_dated++
    if ($row.Updated -lt $cutoff) {
        $candidates.Add($row)
        Write-Step ("candidate {0}  updated~{1:yyyy-MM-dd HH:mm}" -f $row.Id, $row.Updated)
    }
}

$script:Summary.delete_candidates = $candidates.Count

if ($candidates.Count -eq 0) {
    Write-Step 'no sessions older than cutoff; nothing to delete.'
}
elseif ($WhatIf) {
    Write-Step ("WHATIF: would delete {0} session(s) older than {1:yyyy-MM-dd}:" -f $candidates.Count, $cutoff)
    foreach ($row in $candidates) { Write-Dry ("opencode session delete {0}" -f $row.Id) }
}
elseif ($env:OPENCODE_HOUSEKEEPING_CONFIRM -ne '1') {
    # SAFETY GATE 1: no deletion without explicit confirmation.
    Write-Step ("REFUSED: {0} session(s) are older than {1:yyyy-MM-dd} but OPENCODE_HOUSEKEEPING_CONFIRM != '1'." -f $candidates.Count, $cutoff)
    Write-Step 'Nothing was deleted. Re-run with -WhatIf to preview, or set $env:OPENCODE_HOUSEKEEPING_CONFIRM = "1" to allow deletion.'
    $script:Summary.status = 'refused'
}
else {
    foreach ($row in $candidates) {
        $del = Invoke-External -FilePath $OpencodeExe -Arguments @('session', 'delete', $row.Id) -TimeoutMs 90000
        if ($del.ExitCode -eq 0) {
            $script:Summary.deleted++
            Write-Step ("deleted {0}" -f $row.Id)
        }
        else {
            $script:Summary.delete_failed++
            $script:Summary.status = 'partial'
            Write-Output ("[WARN] delete failed for {0} (exit={1}) {2}" -f $row.Id, $del.ExitCode, $del.StdErr.Trim())
        }
    }
}

# ---------------------------------------------------------------------------
# Step 3 - VACUUM (opt-in only; DB is ~35 GB)
# ---------------------------------------------------------------------------
if (-not $EnableVacuum) {
    Write-Step 'vacuum skipped (-EnableVacuum not set).'
    $script:Summary.vacuum = 'skipped'
}
elseif ($WhatIf) {
    Write-Dry 'opencode db "VACUUM"  (would take minutes on a ~35 GB database)'
    $script:Summary.vacuum = 'whatif'
}
elseif ($env:OPENCODE_HOUSEKEEPING_CONFIRM -ne '1') {
    # SAFETY GATE 1 also covers VACUUM.
    Write-Step "REFUSED: -EnableVacuum requested but OPENCODE_HOUSEKEEPING_CONFIRM != '1'. VACUUM not run."
    $script:Summary.vacuum = 'refused'
}
else {
    Write-Step 'running VACUUM (this can take many minutes on a ~35 GB database)...'
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $vac = Invoke-External -FilePath $OpencodeExe -Arguments @('db', 'VACUUM') -TimeoutMs 7200000
    $sw.Stop()
    $script:Summary.vacuum_seconds = [math]::Round($sw.Elapsed.TotalSeconds, 1)
    if ($vac.ExitCode -eq 0 -and -not $vac.TimedOut) {
        $script:Summary.vacuum = 'done'
        Write-Step ("VACUUM done in {0}s" -f $script:Summary.vacuum_seconds)
    }
    else {
        $script:Summary.vacuum = 'failed'
        $script:Summary.status = 'partial'
        Write-Output ("[WARN] VACUUM failed (exit={0} timedout={1}) {2}" -f $vac.ExitCode, $vac.TimedOut, $vac.StdErr.Trim())
    }
}

# ---------------------------------------------------------------------------
# Step 4a - trim tool-output to newest N files
# ---------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $script:ToolOutputDir)) {
    Write-Step 'tool-output missing; nothing to trim.'
}
else {
    try {
        $toolFiles = @(Get-ChildItem -LiteralPath $script:ToolOutputDir -Recurse -File -Force -ErrorAction SilentlyContinue)
        $script:Summary.tool_output_files = $toolFiles.Count

        if ($toolFiles.Count -le $script:KeepNewestFiles) {
            Write-Step ("tool-output has {0} file(s); under keep limit {1}." -f $toolFiles.Count, $script:KeepNewestFiles)
        }
        else {
            $ordered = @($toolFiles | Sort-Object -Property LastWriteTimeUtc -Descending)
            $victims = @($ordered[$script:KeepNewestFiles..($ordered.Count - 1)])
            Write-Step ("tool-output trim: {0} file(s), keeping newest {1}, removing {2}." -f `
                $toolFiles.Count, $script:KeepNewestFiles, $victims.Count)

            $trimAllowed = $WhatIf -or ($env:OPENCODE_HOUSEKEEPING_CONFIRM -eq '1')

            if (-not $trimAllowed) {
                # SAFETY GATE 1 covers the tool-output trim too: deleting is deleting.
                Write-Step ("REFUSED: would remove {0} tool-output file(s) but OPENCODE_HOUSEKEEPING_CONFIRM != '1'. Trim skipped." -f $victims.Count)
                if ($script:Summary.status -eq 'ok') { $script:Summary.status = 'refused' }
            }
            elseif ($WhatIf) {
                foreach ($victim in $victims) {
                    Write-Dry ("remove file {0}" -f $victim.FullName)
                }
            }
            else {
                foreach ($victim in $victims) {
                    try {
                        Remove-Item -LiteralPath $victim.FullName -Force -ErrorAction Stop
                        $script:Summary.tool_output_removed++
                    }
                    catch {
                        Write-Output ("[WARN] could not remove {0}: {1}" -f $victim.FullName, $_.Exception.Message)
                    }
                }
            }

            if ($trimAllowed -and -not $WhatIf) {
                # remove now-empty directories, deepest first
                try {
                    $dirs = @(Get-ChildItem -LiteralPath $script:ToolOutputDir -Recurse -Directory -Force -ErrorAction SilentlyContinue |
                              Sort-Object -Property FullName -Descending)
                    foreach ($dir in $dirs) {
                        try {
                            if (-not (Get-ChildItem -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue)) {
                                Remove-Item -LiteralPath $dir.FullName -Force -ErrorAction SilentlyContinue
                            }
                        }
                        catch { }
                    }
                }
                catch { }
            }
        }
    }
    catch {
        $script:Summary.status = 'partial'
        Write-Output ("[WARN] tool-output trim failed: {0}" -f $_.Exception.Message)
    }
}

# ---------------------------------------------------------------------------
# Step 4b - rotate opencode.log when > 500 MB (rename only, never delete)
# ---------------------------------------------------------------------------
$logBytes = Get-FileBytes -Path $script:LogFile
if ($logBytes -le 0) {
    Write-Step 'opencode.log absent or empty; nothing to rotate.'
}
elseif ($logBytes -le $script:LogRotateBytes) {
    Write-Step ("opencode.log = {0}; under rotate threshold 500 MB." -f (Convert-Size $logBytes))
}
else {
    $stamp  = Get-Date -Format 'yyyyMMdd-HHmmss'
    $target = "$($script:LogFile).$stamp"
    if ($WhatIf) {
        Write-Dry ("rename {0} -> {1}" -f $script:LogFile, $target)
    }
    else {
        try {
            Move-Item -LiteralPath $script:LogFile -Destination $target -Force -ErrorAction Stop
            $script:Summary.log_rotated_to = $target
            Write-Step ("rotated log ({0}) -> {1}" -f (Convert-Size $logBytes), $target)
        }
        catch {
            $script:Summary.status = 'partial'
            Write-Output ("[WARN] log rotation failed: {0}" -f $_.Exception.Message)
        }
    }
}

# ---------------------------------------------------------------------------
# Step 5 - after sizes + supervisor log line
# ---------------------------------------------------------------------------
$script:Summary.tool_output_after = Get-DirBytes  -Path $script:ToolOutputDir
$script:Summary.snapshot_after    = Get-DirBytes  -Path $script:SnapshotDir
$script:Summary.db_after          = Get-FileBytes -Path $script:DbPath

Write-Step ("after: tool-output={0} snapshot={1} db={2}" -f `
    (Convert-Size $script:Summary.tool_output_after), `
    (Convert-Size $script:Summary.snapshot_after), `
    (Convert-Size $script:Summary.db_after))

$logLine = (
    'PHASE1_END token=HOUSEKEEPING_DONE' +
    " status=$($script:Summary.status)" +
    " whatif=$($script:Summary.whatif.ToString().ToLower())" +
    " max_age_days=$($script:Summary.max_age_days)" +
    " listed=$($script:Summary.sessions_listed)" +
    " dated=$($script:Summary.sessions_dated)" +
    " unknown_age=$($script:Summary.sessions_unknown)" +
    " candidates=$($script:Summary.delete_candidates)" +
    " deleted=$($script:Summary.deleted)" +
    " delete_failed=$($script:Summary.delete_failed)" +
    " vacuum=$($script:Summary.vacuum)" +
    " vacuum_seconds=$($script:Summary.vacuum_seconds)" +
    " tool_output_before=$($script:Summary.tool_output_before)" +
    " tool_output_after=$($script:Summary.tool_output_after)" +
    " tool_output_files=$($script:Summary.tool_output_files)" +
    " tool_output_removed=$($script:Summary.tool_output_removed)" +
    " snapshot_before=$($script:Summary.snapshot_before)" +
    " snapshot_after=$($script:Summary.snapshot_after)" +
    " db_before=$($script:Summary.db_before)" +
    " db_after=$($script:Summary.db_after)" +
    " log_rotated_to=$($script:Summary.log_rotated_to)"
)

Append-SupervisorLog -Leaf ("{0} {1}" -f (Get-Date -Format 'o'), $logLine)

Write-Output ''
Write-Output '--- summary ---'
foreach ($key in $script:Summary.Keys) {
    Write-Output ("{0,-20} {1}" -f $key, $script:Summary[$key])
}
Write-Output ("supervisor log      {0}" -f $script:SupervisorLog)

exit 0
