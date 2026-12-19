#Requires -Version 5.1
<#
.SYNOPSIS
  Detached launcher for opencode-supervisor.ps1.

.DESCRIPTION
  Starts the supervisor as a detached, hidden process, redirects the supervisor's
  OWN stdout/stderr to files under STATE_DIR, writes the supervisor PID to
  <STATE_DIR>\supervisor.pid, prints the PID and returns immediately.

  The supervisor independently redirects its child (opencode) to
  opencode.stdout.log / opencode.stderr.log, so no child stdout/stderr is
  inherited or queued through this launcher.

.PARAMETER ProjectDir
  Project root (required). STATE_DIR resolves to <ProjectDir>\.opencode\state\supervisor.

.PARAMETER SpecPath
  Path to session.json. Defaults to <STATE_DIR>\session.json.

.PARAMETER LogDir
  Directory for supervisor.out.log / supervisor.err.log. Defaults to STATE_DIR.
  The PID file always lives in STATE_DIR.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ProjectDir,

    [string]$SpecPath,

    [string]$LogDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Windows CommandLineToArgvW-compatible quoting (keeps paths with spaces intact).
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

try {
    $stateDir = Join-Path $ProjectDir '.opencode\state\supervisor'
    if (-not (Test-Path -LiteralPath $stateDir)) {
        New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
    }
    if ([string]::IsNullOrWhiteSpace($SpecPath)) {
        $SpecPath = Join-Path $stateDir 'session.json'
    }
    if ([string]::IsNullOrWhiteSpace($LogDir)) {
        $LogDir = $stateDir
    }
    if (-not (Test-Path -LiteralPath $LogDir)) {
        New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    }

    $supervisor = Join-Path $PSScriptRoot 'opencode-supervisor.ps1'
    if (-not (Test-Path -LiteralPath $supervisor)) {
        throw "supervisor script not found: $supervisor"
    }

    $outLog   = Join-Path $LogDir 'supervisor.out.log'
    $errLog   = Join-Path $LogDir 'supervisor.err.log'
    $pidFile  = Join-Path $stateDir 'supervisor.pid'

    $psExe = Join-Path $PSHOME 'powershell.exe'
    $argTokens = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $supervisor,
        '-ProjectDir', $ProjectDir, '-SpecPath', $SpecPath
    )
    $argString = ConvertTo-ArgString -Argv $argTokens

    $proc = Start-Process -FilePath $psExe `
        -ArgumentList $argString `
        -RedirectStandardOutput $outLog `
        -RedirectStandardError $errLog `
        -WindowStyle Hidden `
        -PassThru

    $ascii = New-Object System.Text.ASCIIEncoding
    [System.IO.File]::WriteAllText($pidFile, [string]$proc.Id, $ascii)

    Write-Output $proc.Id
}
catch {
    Write-Error $_
    exit 1
}
