#Requires -Version 5.1
<#
.SYNOPSIS
    Install the tokensave MCP server binary and confirm "tokensave serve" is reachable.

.DESCRIPTION
    tokensave (tokensave-dev/tokensave-cli, MIT, Rust) indexes a repository into a
    local libSQL knowledge graph and exposes it to agents over MCP. Code never
    leaves the machine; no API key is used.

    This script installs the prebuilt Windows release into
      %LOCALAPPDATA%\Programs\tokensave\tokensave.exe
    verifies the SHA256 against the release SHA256SUMS, and appends that directory
    to the User PATH. Idempotent: when the pinned version already answers
    "tokensave --version" the download is skipped.

    It does NOT run "tokensave install": opencode.jsonc is the source of truth for
    the MCP entry (mcp.tokensave -> ["tokensave", "serve"]), and tokensave's own
    installer would rewrite the config and append an instructions entry.

    ASCII only. No BOM. PowerShell 5.1 compatible.

.PARAMETER Version
    Release version to pin. Default 7.17.3, the newest release that still ships a
    Windows asset (checked 2026-12-06). macOS/Linux builds exist for newer
    versions; the companion install-tokensave.sh pins the same version on purpose.

.PARAMETER DryRun
    Print the plan and exit without downloading or writing anything.

.PARAMETER Force
    Reinstall even when the pinned version already runs.

.EXAMPLE
    .\scripts\install-tokensave.ps1

.EXAMPLE
    .\scripts\install-tokensave.ps1 -Version 7.17.3 -VerboseOutput

.NOTES
    Do not use the npm package named "tokensave": it is an unrelated project
    (contentforge-press/tokensaver). tokensave is distributed via crates.io,
    Homebrew, Scoop and GitHub release archives.
#>

[CmdletBinding()]
param(
    [string]$Version = '7.17.3',
    [switch]$DryRun,
    [switch]$Force,
    [switch]$VerboseOutput
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = 'tokensave-dev/tokensave-cli'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\tokensave'
$ExePath = Join-Path $InstallDir 'tokensave.exe'
$TempDir = Join-Path $env:TEMP ("tokensave-install-" + [Guid]::NewGuid().ToString('N'))

function Write-Step {
    param([string]$Message)
    Write-Host "[tokensave] $Message"
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[tokensave] WARN: $Message" -ForegroundColor Yellow
}

function Get-TokensaveArch {
    $arch = $env:PROCESSOR_ARCHITECTURE
    # PROCESSOR_ARCHITEW6432 is set when a 32-bit PowerShell runs on 64-bit Windows.
    if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
    switch ($arch.ToUpperInvariant()) {
        'AMD64' { return 'x86_64' }
        'ARM64' { return 'aarch64' }
        default { throw "Unsupported Windows architecture: $arch (tokensave ships x86_64 and aarch64 only)" }
    }
}

function Get-InstalledVersion {
    if (-not (Test-Path -LiteralPath $ExePath)) { return $null }
    try {
        $raw = (& $ExePath --version 2>&1 | Out-String).Trim()
    } catch {
        return $null
    }
    $m = [regex]::Match($raw, '(\d+\.\d+\.\d+)')
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}

function Ensure-UserPath {
    param([string]$Directory)
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $entries = @()
    if (-not [string]::IsNullOrWhiteSpace($userPath)) {
        $entries = $userPath -split ';' | Where-Object { $_ -ne '' }
    }
    if ($entries -contains $Directory) {
        Write-Step "PATH already contains $Directory"
        return $false
    }
    $newPath = if ($entries.Count -eq 0) { $Directory } else { ($entries -join ';') + ';' + $Directory }
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
    Write-Step "Appended to User PATH: $Directory"
    return $true
}

$arch = Get-TokensaveArch
$assetName = "tokensave-v$Version-$arch-windows.zip"
$baseUrl = "https://github.com/$Repo/releases/download/v$Version"

Write-Step "Repo:        $Repo"
Write-Step "Version:     $Version"
Write-Step "Asset:       $assetName"
Write-Step "Install dir: $InstallDir"

$installed = Get-InstalledVersion
if ($installed -eq $Version -and -not $Force) {
    Write-Step "tokensave $installed already installed - verifying only" 
    $changedPath = Ensure-UserPath -Directory $InstallDir
    if ($changedPath) {
        Write-Warn "A new terminal is required before 'tokensave' resolves from PATH."
    }
    & $ExePath --version
    exit 0
}
if ($installed) {
    Write-Step "Replacing installed version $installed with pinned $Version"
}

if ($DryRun) {
    Write-Step "DRY RUN - would download $baseUrl/$assetName"
    Write-Step "DRY RUN - would verify SHA256 against $baseUrl/SHA256SUMS"
    Write-Step "DRY RUN - would extract to $InstallDir and register it on User PATH"
    exit 0
}

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    $sumsPath = Join-Path $TempDir 'SHA256SUMS'
    $zipPath = Join-Path $TempDir $assetName

    Write-Step "Downloading SHA256SUMS"
    Invoke-WebRequest -Uri "$baseUrl/SHA256SUMS" -OutFile $sumsPath -UseBasicParsing

    $expected = $null
    foreach ($line in Get-Content -LiteralPath $sumsPath) {
        if ($line -match ("^([0-9a-fA-F]{64})\s+" + [regex]::Escape($assetName) + "$")) {
            $expected = $Matches[1].ToLowerInvariant()
            break
        }
    }
    if (-not $expected) {
        throw "SHA256SUMS has no entry for $assetName. The release may not ship this architecture."
    }

    Write-Step "Downloading $assetName (about 22 MB)"
    Invoke-WebRequest -Uri "$baseUrl/$assetName" -OutFile $zipPath -UseBasicParsing

    $actual = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $expected) {
        throw "SHA256 mismatch for $assetName. expected=$expected actual=$actual. Nothing was installed."
    }
    Write-Step "SHA256 verified: $actual"

    if (-not (Test-Path -LiteralPath $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }
    Expand-Archive -LiteralPath $zipPath -DestinationPath $InstallDir -Force
    if (-not (Test-Path -LiteralPath $ExePath)) {
        # The pinned archive keeps tokensave.exe at the root. Stay robust anyway: if a
        # future archive nests it, move the first match up so $ExePath is always correct.
        $nested = Get-ChildItem -LiteralPath $InstallDir -Recurse -Filter 'tokensave.exe' -File | Select-Object -First 1
        if (-not $nested) {
            throw "Archive did not contain tokensave.exe. Check the extracted files in $InstallDir"
        }
        Move-Item -LiteralPath $nested.FullName -Destination $ExePath -Force
    }
    Write-Step "Extracted -> $ExePath"
} finally {
    Remove-Item -LiteralPath $TempDir -Recurse -Force -ErrorAction SilentlyContinue
}

$changedPath = Ensure-UserPath -Directory $InstallDir
$resolved = & $ExePath --version
Write-Step "Installed version: $resolved"

if ($changedPath) {
    Write-Warn "A new terminal is required before 'tokensave' resolves from PATH."
}
Write-Step "MCP entry: opencode.jsonc mcp.tokensave -> [\"tokensave\", \"serve\"]"
Write-Step "Index on demand: cd <project>; tokensave init   (auto_init also covers git repos on first serve)"
exit 0
