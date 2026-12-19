#Requires -Version 5.1
<#
.SYNOPSIS
    Install ripgrep (rg) on Windows and confirm it is reachable on PATH.

.DESCRIPTION
    Idempotent. When rg is already available the script prints its version and
    exits 0. Otherwise it installs ripgrep with winget, refreshes PATH from the
    User and Machine environment, and re-checks. When rg is still missing it
    prints manual install commands and exits 1.

    ASCII only. No BOM. PowerShell 5.1 compatible.

.EXAMPLE
    .\scripts\install-ripgrep.ps1
#>

$ErrorActionPreference = 'Continue'

$WingetPackageId = 'BurntSushi.ripgrep.MSVC'

function Get-RgCommand {
    $cmd = Get-Command rg -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd }

    # winget portable shims live here and may not be on the current PATH yet.
    $links = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links'
    if (Test-Path -LiteralPath $links) {
        $exe = Join-Path $links 'rg.exe'
        if (Test-Path -LiteralPath $exe) {
            $found = Get-Command $exe -ErrorAction SilentlyContinue
            if ($found) { return $found }
        }
    }
    return $null
}

function Update-SessionPath {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $parts = @()
    if ($userPath) { $parts += $userPath }
    if ($machinePath) { $parts += $machinePath }
    if ($parts.Count -gt 0) {
        $env:Path = ($parts -join ';')
    }
}

function Show-RgInfo($cmd) {
    $source = $cmd.Source
    if (-not $source) { $source = $cmd.Definition }
    Write-Output "rg path: $source"
    $versionLines = & $source --version 2>&1
    foreach ($line in $versionLines) {
        Write-Output $line
    }
}

function Show-ManualHelp {
    Write-Output 'install-ripgrep: install ripgrep manually, then restart OpenCode/TUI:'
    Write-Output '  winget install --id BurntSushi.ripgrep.MSVC -e --source winget --accept-source-agreements --accept-package-agreements'
    Write-Output '  scoop install ripgrep'
    Write-Output '  choco install ripgrep'
}

Write-Output 'install-ripgrep: checking for ripgrep (rg) ...'

$rg = Get-RgCommand
if (-not $rg) {
    # The package may already be installed but missing from this process PATH.
    Update-SessionPath
    $rg = Get-RgCommand
}
if ($rg) {
    Write-Output 'install-ripgrep: ripgrep is already installed. Nothing to do.'
    Show-RgInfo $rg
    exit 0
}

$winget = Get-Command winget -ErrorAction SilentlyContinue
if (-not $winget) {
    Write-Output 'install-ripgrep: ERROR - winget was not found on this machine.'
    Show-ManualHelp
    exit 1
}

Write-Output "install-ripgrep: installing $WingetPackageId with winget ..."
$wingetArgs = @(
    'install',
    '--id', $WingetPackageId,
    '-e',
    '--source', 'winget',
    '--accept-source-agreements',
    '--accept-package-agreements',
    '--silent'
)
& winget @wingetArgs
$exitCode = $LASTEXITCODE
Write-Output "install-ripgrep: winget exit code $exitCode"

Update-SessionPath

$rg = Get-RgCommand
if ($rg) {
    Show-RgInfo $rg
    Write-Output 'Restart OpenCode/TUI so the server picks up the new PATH'
    exit 0
}

Write-Output 'install-ripgrep: ERROR - ripgrep is still not available on PATH.'
Show-ManualHelp
Write-Output "install-ripgrep: open a new terminal after installing; winget links live in $env:LOCALAPPDATA\Microsoft\WinGet\Links"
exit 1
