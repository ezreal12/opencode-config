#Requires -Version 5.1
<#
.SYNOPSIS
    Enable (or remove) per-user Windows Error Reporting local crash dumps for opencode.exe.

.DESCRIPTION
    Writes HKCU\Software\Microsoft\Windows\Windows Error Reporting\LocalDumps\opencode.exe
    so that a crashing opencode.exe writes a full dump instead of vanishing.

    Scope
      HKCU only, so no elevation is required - and that is also the limit:
      these settings apply ONLY to opencode.exe processes started by the CURRENT user
      in the CURRENT user profile. A dump cannot be captured for a process owned by
      another user or by a service account, and opencode started elevated may run under
      a different profile than the one you configured here.

    Values written
      DumpFolder  REG_EXPAND_SZ   folder that receives the .dmp files
      DumpCount   REG_DWORD       10 (keep the newest 10 dumps, older ones are recycled)
      DumpType    REG_DWORD       1 = mini, 2 = full (default 2)

    This script does not start, stop, or modify opencode.exe.

.PARAMETER DumpFolder
    Target folder for dumps. Created when missing.

.PARAMETER DumpType
    1 = mini dump, 2 = full dump.

.PARAMETER DumpCount
    How many dumps WER keeps before recycling the oldest.

.PARAMETER Remove
    Delete the LocalDumps\opencode.exe key instead of writing it.
#>
[CmdletBinding()]
param(
    [string]$DumpFolder = (Join-Path $env:LOCALAPPDATA 'CrashDumps'),

    [ValidateSet(1, 2)]
    [int]$DumpType = 2,

    [ValidateRange(1, 100)]
    [int]$DumpCount = 10,

    [switch]$Remove
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$keyPath     = 'HKCU:\Software\Microsoft\Windows\Windows Error Reporting\LocalDumps\opencode.exe'
$parentPath  = 'HKCU:\Software\Microsoft\Windows\Windows Error Reporting\LocalDumps'
$dumpTypeName = if ($DumpType -eq 2) { 'full' } else { 'mini' }

function Write-Line {
    param([string]$Message)
    Write-Output $Message
}

function Show-KeyValues {
    param([string]$Path)

    if (-not (Test-Path -LiteralPath $Path)) {
        Write-Line ("  (key does not exist: {0})" -f $Path)
        return
    }

    $key = Get-Item -LiteralPath $Path -ErrorAction Stop
    Write-Line ("  key: {0}" -f $Path)
    foreach ($name in @($key.GetValueNames())) {
        if ([string]::IsNullOrEmpty($name)) { continue }
        try {
            $kindName = $key.GetValueKind($name).ToString()
            $value    = $key.GetValue($name)
        }
        catch {
            continue
        }
        $display = $value
        if ($kindName -eq 'ExpandString') {
            $expanded = [System.Environment]::ExpandEnvironmentVariables([string]$value)
            $display  = "$value  ->  $expanded"
        }
        Write-Line ("    {0,-12} [{1}] {2}" -f $name, $kindName, $display)
    }
}

try {
    Write-Line 'opencode local crash dumps (HKCU, per-user)'
    Write-Line ("  exe          opencode.exe")
    Write-Line ("  dump folder  {0}" -f $DumpFolder)
    Write-Line ("  dump type    {0} ({1})" -f $DumpType, $dumpTypeName)
    Write-Line ("  dump count   {0}" -f $DumpCount)
    Write-Line ''

    if ($Remove) {
        if (Test-Path -LiteralPath $keyPath) {
            Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction Stop
            Write-Line ("removed {0}" -f $keyPath)
        }
        else {
            Write-Line ("nothing to remove; key not present: {0}" -f $keyPath)
        }

        # Clean up the parent LocalDumps key only when we left it empty.
        try {
            if (Test-Path -LiteralPath $parentPath) {
                $parent = Get-Item -LiteralPath $parentPath -ErrorAction Stop
                if (@($parent.GetSubKeyNames()).Count -eq 0 -and @($parent.GetValueNames()).Count -eq 0) {
                    Remove-Item -LiteralPath $parentPath -Force -ErrorAction Stop
                    Write-Line ("removed empty parent {0}" -f $parentPath)
                }
            }
        }
        catch {
            Write-Line ("  note: parent cleanup skipped ({0})" -f $_.Exception.Message)
        }

        Write-Line ''
        Write-Line '--- resulting HKCU state ---'
        Show-KeyValues -Path $keyPath
        exit 0
    }

    # Create the dump folder up front: WER will not create a missing DumpFolder for you.
    if (-not (Test-Path -LiteralPath $DumpFolder)) {
        New-Item -ItemType Directory -Path $DumpFolder -Force -ErrorAction Stop | Out-Null
        Write-Line ("created dump folder {0}" -f $DumpFolder)
    }
    else {
        Write-Line ("dump folder already exists: {0}" -f $DumpFolder)
    }

    if (-not (Test-Path -LiteralPath $keyPath)) {
        New-Item -Path $keyPath -Force -ErrorAction Stop | Out-Null
    }

    # DumpFolder must be REG_EXPAND_SZ so %LOCALAPPDATA% style paths still resolve.
    New-ItemProperty -LiteralPath $keyPath -Name 'DumpFolder' -PropertyType ExpandString `
        -Value $DumpFolder -Force -ErrorAction Stop | Out-Null

    New-ItemProperty -LiteralPath $keyPath -Name 'DumpCount' -PropertyType DWord `
        -Value ([int]$DumpCount) -Force -ErrorAction Stop | Out-Null

    New-ItemProperty -LiteralPath $keyPath -Name 'DumpType' -PropertyType DWord `
        -Value ([int]$DumpType) -Force -ErrorAction Stop | Out-Null

    Write-Line ''
    Write-Line '--- resulting HKCU state ---'
    Show-KeyValues -Path $keyPath

    Write-Line ''
    Write-Line '--- scope ---'
    Write-Line '  This is an HKCU (current-user) setting, which is why no admin rights are needed.'
    Write-Line '  It applies ONLY to opencode.exe processes started by the current user in this profile.'
    Write-Line '  Processes owned by another user, by a service, or started under a different profile'
    Write-Line '  will NOT produce dumps from this key. For machine-wide coverage you would need the'
    Write-Line '  HKLM equivalent, which requires elevation and is intentionally out of scope here.'
    Write-Line ''
    Write-Line '  Dumps are written to the folder above and named opencode.exe.<pid>.dmp.'
    Write-Line '  A new opencode.exe process must start for the setting to take effect on it.'

    exit 0
}
catch {
    Write-Output ''
    Write-Output ("[ERROR] {0}" -f $_.Exception.Message)
    exit 1
}
