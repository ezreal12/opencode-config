#Requires -Version 5.1
<#
.SYNOPSIS
    Idempotently install the OpenCode supervisor for a project directory.

.DESCRIPTION
    Prepares (but never starts) the supervisor stack:

      1. Verify the expected scripts exist and report any missing.
      2. Create STATE_DIR.
      3. Write session.json ONLY when it does not already exist. The argv is derived from
         the command line of a running opencode.exe process matched on -ProjectDir when
         one is found, otherwise from -Argv. An existing session.json is never overwritten
         without -Force.
      4. Register two Scheduled Tasks (skipped under -DryRun):
           opencode-supervisor-<leafname>   at logon      -> opencode-supervisor.ps1
           opencode-housekeeping-daily      daily 03:30   -> opencode-housekeeping.ps1 -WhatIf
      5. Print a summary.

    Nothing is started by this script. The tasks only fire at logon / 03:30, and the
    housekeeping task always runs with -WhatIf.

.PARAMETER ProjectDir
    Project whose opencode sessions the supervisor manages.

.PARAMETER SpecPath
    Optional spec document. Recorded in the summary and copied into STATE_DIR\spec.md
    only when that copy does not already exist.

.PARAMETER DryRun
    Print the planned actions and change nothing.

.PARAMETER Argv
    Fallback argv for session.json when no running opencode process matches -ProjectDir.

.PARAMETER StateDir
    State directory. Defaults to <ProjectDir>\.opencode\state\supervisor.

.PARAMETER Force
    Allow session.json to be rewritten and existing copy targets to be replaced.

.PARAMETER RequiredScripts
    Script file names expected next to this installer. Override to match your layout.
#>
[CmdletBinding()]
param(
    [string]$ProjectDir = 'C:\Users\<user>\Desktop\work\project',

    [string]$SpecPath = '',

    [switch]$DryRun,

    [string[]]$Argv = @(),

    [string]$StateDir = '',

    [string]$OpencodeExe = 'C:\Users\<user>\.opencode\bin\opencode.exe',

    [switch]$Force,

    [string[]]$RequiredScripts = @(
        'opencode-supervisor.ps1',
        'opencode-supervisor-start.ps1',
        'opencode-crash-cleanup.ps1',
        'opencode-continue.ps1',
        'opencode-housekeeping.ps1',
        'enable-opencode-localdumps.ps1',
        'install-opencode-supervisor.ps1',
        'verify-opencode-supervisor.ps1'
    )
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
$script:ScriptRoot = $PSScriptRoot
if ([string]::IsNullOrWhiteSpace($script:ScriptRoot)) {
    $script:ScriptRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
}

if ([string]::IsNullOrWhiteSpace($StateDir)) {
    $StateDir = Join-Path (Join-Path (Join-Path $ProjectDir '.opencode') 'state') 'supervisor'
}

$leafName       = Split-Path -Leaf $ProjectDir
$sessionJson    = Join-Path $StateDir 'session.json'
$supervisorPs1  = Join-Path $script:ScriptRoot 'opencode-supervisor.ps1'
$housekeepingPs1 = Join-Path $script:ScriptRoot 'opencode-housekeeping.ps1'
$taskSupervisor = "opencode-supervisor-$leafName"
$taskHousekeep  = 'opencode-housekeeping-daily'
$powershellExe  = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

$script:Issues = New-Object System.Collections.Generic.List[string]

function Write-Step { param([string]$Message) Write-Output ("[step] {0}" -f $Message) }
function Write-Plan { param([string]$Message) Write-Output ("[DRYRUN] {0}" -f $Message) }
function Write-Warn { param([string]$Message) Write-Output ("[WARN] {0}" -f $Message) }

function Test-PathExists {
    param([string]$Path)
    return (Test-Path -LiteralPath $Path)
}

function ConvertTo-ArgvList {
    <#
        Split a Windows command line into tokens without invoking a shell.
        Quoted segments stay intact; the first token (the exe) is dropped by the caller.
    #>
    param([Parameter(Mandatory)][AllowEmptyString()][string]$CommandLine)

    $tokens = New-Object System.Collections.Generic.List[string]
    $pattern = '"([^"]*)"|(\S+)'
    foreach ($m in [regex]::Matches($CommandLine, $pattern)) {
        if ($m.Groups[1].Success) { $tokens.Add($m.Groups[1].Value) }
        elseif ($m.Groups[2].Success) { $tokens.Add($m.Groups[2].Value) }
    }
    return ,$tokens.ToArray()
}

function Find-RunningOpencodeForProject {
    <#
        Return the first opencode.exe process whose command line mentions -ProjectDir.
        Read-only: Get-CimInstance only.
    #>
    param([Parameter(Mandatory)][string]$Path)

    $needle = $Path.TrimEnd('\')
    $procs = @()
    try {
        $procs = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='opencode.exe'" -ErrorAction Stop)
    }
    catch {
        Write-Warn ("could not enumerate processes: {0}" -f $_.Exception.Message)
        return $null
    }

    foreach ($proc in $procs) {
        $cmd = $proc.CommandLine
        if ([string]::IsNullOrWhiteSpace($cmd)) { continue }
        if ($cmd.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            return $proc
        }
    }
    return $null
}

function New-SessionObject {
    param(
        [Parameter(Mandatory)][AllowEmptyCollection()][string[]]$SessionArgv,
        [Parameter(Mandatory)][string]$Source,
        [object]$SourceProcess = $null
    )

    $obj = [ordered]@{
        version      = 1
        project_dir  = $ProjectDir
        opencode_exe = $OpencodeExe
        argv         = [string[]]$SessionArgv
        source       = $Source
        created_at   = (Get-Date -Format 'o')
        host         = $env:COMPUTERNAME
        user         = $env:USERNAME
    }

    if ($null -ne $SourceProcess) {
        $obj['source_pid']      = [int]$SourceProcess.ProcessId
        $obj['source_cmdline']  = [string]$SourceProcess.CommandLine
    }

    return [pscustomobject]$obj
}

function Register-TaskSafe {
    param(
        [Parameter(Mandatory)][string]$TaskName,
        [Parameter(Mandatory)][string]$ScriptPath,
        [Parameter(Mandatory = $false)][AllowEmptyString()][string]$ScriptArgs = '',
        [Parameter(Mandatory)][Microsoft.Management.Infrastructure.CimInstance]$Trigger,
        [Parameter(Mandatory)][string]$Description,
        [Parameter(Mandatory)][string]$Ttl
    )

    $argLine = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$ScriptPath`""
    if (-not [string]::IsNullOrWhiteSpace($ScriptArgs)) {
        $argLine = $argLine + ' ' + $ScriptArgs
    }

    $action = New-ScheduledTaskAction -Execute $powershellExe `
        -Argument $argLine `
        -WorkingDirectory $script:ScriptRoot

    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries -StartWhenAvailable `
        -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew

    try {
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $Trigger `
            -Settings $settings -Description $Description -Force -ErrorAction Stop | Out-Null
        Write-Step ("registered task {0}" -f $TaskName)
        return $true
    }
    catch {
        $script:Issues.Add("task '$TaskName' registration failed: $($_.Exception.Message)")
        Write-Warn ("task {0} registration failed: {1}" -f $TaskName, $_.Exception.Message)
        return $false
    }
}

# ---------------------------------------------------------------------------
Write-Output '=========================================================='
Write-Output ' opencode supervisor installer'
Write-Output '=========================================================='
Write-Output ("project dir  {0}" -f $ProjectDir)
Write-Output ("leaf name    {0}" -f $leafName)
Write-Output ("script root  {0}" -f $script:ScriptRoot)
Write-Output ("state dir    {0}" -f $StateDir)
Write-Output ("session json {0}" -f $sessionJson)
Write-Output ("dry run      {0}" -f $DryRun)
Write-Output ("force        {0}" -f $Force)
Write-Output ''

# ---------------------------------------------------------------------------
# Step 1 - verify expected scripts
# ---------------------------------------------------------------------------
Write-Step ("1/5 verify {0} expected script(s)" -f $RequiredScripts.Count)
$missing = New-Object System.Collections.Generic.List[string]
foreach ($name in $RequiredScripts) {
    $candidate = Join-Path $script:ScriptRoot $name
    if (Test-PathExists -Path $candidate) {
        Write-Output ("   present  {0}" -f $name)
    }
    else {
        Write-Output ("   MISSING  {0}" -f $name)
        $missing.Add($name)
    }
}

if ($missing.Count -gt 0) {
    Write-Warn ("{0} of {1} expected script(s) missing: {2}" -f `
        $missing.Count, $RequiredScripts.Count, ($missing -join ', '))
    $script:Issues.Add("missing scripts: $($missing -join ', ')")
}
else {
    Write-Output ("   all {0} script(s) present" -f $RequiredScripts.Count)
}

# Discovery line: show what actually exists so a different naming scheme is still visible.
try {
    $present = @(Get-ChildItem -LiteralPath $script:ScriptRoot -Filter '*opencode*.ps1' -File -ErrorAction SilentlyContinue |
                 Sort-Object Name | Select-Object -ExpandProperty Name)
    if ($present.Count -gt 0) {
        Write-Output ("   discovered {0} opencode-*.ps1 in script root: {1}" -f $present.Count, ($present -join ', '))
    }
    else {
        Write-Output '   no opencode-*.ps1 files discovered in script root'
    }
}
catch {
    Write-Output '   (discovery listing skipped)'
}

if ($RequiredScripts -ne $null -and $missing.Count -gt 0) {
    Write-Output '   hint: pass -RequiredScripts to match this installation''s script names'
}

if (-not (Test-PathExists -Path $OpencodeExe)) {
    Write-Warn ("opencode executable not found: {0}" -f $OpencodeExe)
    $script:Issues.Add("opencode exe missing: $OpencodeExe")
}

$specCopyPath = $null
if (-not [string]::IsNullOrWhiteSpace($SpecPath)) {
    if (Test-PathExists -Path $SpecPath) {
        $specCopyPath = Join-Path $StateDir 'spec.md'
        Write-Output ("   spec      {0}" -f $SpecPath)
    }
    else {
        Write-Warn ("spec path does not exist: {0}" -f $SpecPath)
        $script:Issues.Add("spec path missing: $SpecPath")
    }
}

# ---------------------------------------------------------------------------
# Step 2 - STATE_DIR
# ---------------------------------------------------------------------------
Write-Step ("2/5 ensure state dir {0}" -f $StateDir)
if (Test-PathExists -Path $StateDir) {
    Write-Output '   already exists'
}
elseif ($DryRun) {
    Write-Plan ("create directory {0}" -f $StateDir)
}
else {
    try {
        New-Item -ItemType Directory -Path $StateDir -Force -ErrorAction Stop | Out-Null
        Write-Output '   created'
    }
    catch {
        Write-Warn ("could not create state dir: {0}" -f $_.Exception.Message)
        $script:Issues.Add("state dir creation failed: $($_.Exception.Message)")
    }
}

# ---------------------------------------------------------------------------
# Step 3 - session.json (never overwritten without -Force)
# ---------------------------------------------------------------------------
Write-Step ("3/5 session.json -> {0}" -f $sessionJson)

$sessionExists = Test-PathExists -Path $sessionJson
if ($sessionExists -and -not $Force) {
    Write-Output '   already exists; leaving untouched (pass -Force to rewrite)'
}
else {
    $running = Find-RunningOpencodeForProject -Path $ProjectDir
    $derivedArgv = @()
    $source = ''

    if ($null -ne $running) {
        $tokens = ConvertTo-ArgvList -CommandLine ([string]$running.CommandLine)
        if ($tokens.Count -gt 1) {
            $derivedArgv = @($tokens[1..($tokens.Count - 1)])
        }
        $source = 'running-process'
        Write-Output ("   derived argv from running pid {0}" -f $running.ProcessId)
    }
    elseif ($Argv.Count -gt 0) {
        $derivedArgv = @($Argv)
        $source = 'parameter'
        Write-Output '   derived argv from -Argv parameter'
    }
    else {
        $source = 'default'
        $derivedArgv = @('--auto', '-c')
        Write-Warn '   no running process matched and -Argv empty; using default argv --auto -c'
    }

    Write-Output ("   argv      {0}" -f ($derivedArgv -join ' '))

    $payload = New-SessionObject -SessionArgv $derivedArgv -Source $source -SourceProcess $running
    $json = $payload | ConvertTo-Json -Depth 4

    if ($DryRun) {
        Write-Plan ("write {0}" -f $sessionJson)
        Write-Output '   --- would write ---'
        foreach ($line in ($json -split "`r?`n")) { Write-Output ("   | {0}" -f $line) }
        Write-Output '   --- end ---'
    }
    else {
        try {
            Set-Content -LiteralPath $sessionJson -Value $json -Encoding UTF8 -ErrorAction Stop
            Write-Output '   written'
        }
        catch {
            Write-Warn ("could not write session.json: {0}" -f $_.Exception.Message)
            $script:Issues.Add("session.json write failed: $($_.Exception.Message)")
        }
    }
}

# optional spec copy, never overwriting
if ($null -ne $specCopyPath) {
    if (Test-PathExists -Path $specCopyPath) {
        if ($Force) { Write-Output ("   spec copy exists; -Force would replace {0}" -f $specCopyPath) }
        else { Write-Output ("   spec copy already present: {0}" -f $specCopyPath) }
    }
    if ($DryRun) {
        Write-Plan ("copy {0} -> {1}" -f $SpecPath, $specCopyPath)
    }
    elseif (-not (Test-PathExists -Path $specCopyPath) -or $Force) {
        try {
            Copy-Item -LiteralPath $SpecPath -Destination $specCopyPath -Force -ErrorAction Stop
            Write-Output ("   spec copied to {0}" -f $specCopyPath)
        }
        catch {
            Write-Warn ("spec copy failed: {0}" -f $_.Exception.Message)
            $script:Issues.Add("spec copy failed: $($_.Exception.Message)")
        }
    }
}

# ---------------------------------------------------------------------------
# Step 4 - scheduled tasks
# ---------------------------------------------------------------------------
Write-Step '4/5 scheduled tasks'

if (-not (Test-PathExists -Path $supervisorPs1)) {
    Write-Warn ("supervisor script missing, task would be useless: {0}" -f $supervisorPs1)
    $script:Issues.Add("supervisor script missing: $supervisorPs1")
}

if ($DryRun) {
    Write-Plan ("register task '{0}' (AtLogOn) -> powershell -File `"{1}`"" -f $taskSupervisor, $supervisorPs1)
    Write-Plan ("register task '{0}' (Daily 03:30) -> powershell -File `"{1}`" -WhatIf" -f $taskHousekeep, $housekeepingPs1)
}
else {
    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn
    [void](Register-TaskSafe -TaskName $taskSupervisor -ScriptPath $supervisorPs1 `
        -Trigger $logonTrigger -Description "Start opencode supervisor for $leafName at logon." -Ttl 'logon')

    $dailyTrigger = New-ScheduledTaskTrigger -Daily -At '03:30'
    # Housekeeping is ALWAYS registered with -WhatIf: the task reports, it never deletes.
    [void](Register-TaskSafe -TaskName $taskHousekeep -ScriptPath $housekeepingPs1 -ScriptArgs '-WhatIf' `
        -Trigger $dailyTrigger -Description 'Daily opencode housekeeping report (-WhatIf, read-only).' -Ttl 'daily')
}

# ---------------------------------------------------------------------------
# Step 5 - summary
# ---------------------------------------------------------------------------
Write-Step '5/5 summary'
Write-Output ''
Write-Output '--- summary ---'
Write-Output ("project dir        {0}" -f $ProjectDir)
Write-Output ("state dir          {0}" -f $StateDir)
Write-Output ("state dir exists   {0}" -f (Test-PathExists -Path $StateDir))
Write-Output ("session.json       {0}" -f $(if (Test-PathExists -Path $sessionJson) { 'present' } else { 'absent' }))
Write-Output ("supervisor task    {0}" -f $taskSupervisor)
Write-Output ("housekeeping task  {0}" -f $taskHousekeep)
Write-Output ("dry run            {0}" -f $DryRun)
Write-Output ("missing scripts    {0}" -f $missing.Count)
Write-Output ("issues             {0}" -f $script:Issues.Count)
foreach ($issue in $script:Issues) { Write-Output ("  - {0}" -f $issue) }
Write-Output ''
Write-Output 'Nothing was started. The supervisor task runs at logon; housekeeping runs daily'
Write-Output 'at 03:30 with -WhatIf, so it only reports and never deletes.'

if ($DryRun) {
    Write-Output ''
    Write-Output 'DRY RUN: no files were written and no tasks were registered.'
}

exit 0
