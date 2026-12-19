#Requires -Version 5.1
<#
.SYNOPSIS
    Install the mdBook CLI binary and confirm "mdbook --version" answers.

.DESCRIPTION
    mdBook (rust-lang/mdBook, MPL-2.0, Rust) builds a navigable HTML book from
    Markdown files. This script downloads the prebuilt Windows release
      mdbook-v<version>-x86_64-pc-windows-msvc.zip
    verifies its SHA256 against the hash pinned in this script, extracts
      %LOCALAPPDATA%\Programs\mdbook\mdbook.exe
    and appends that directory to the User PATH. Idempotent: when the pinned
    version already answers "mdbook --version" the download is skipped.

    mdBook releases ship no checksum file, so the asset hash is pinned here.
    Update both the Version default and the hash map when bumping the pin.

    ASCII only. No BOM. PowerShell 5.1 compatible.

.PARAMETER Version
    Release version to pin. Default 0.5.4 (latest release, checked 2026-12-19).

.PARAMETER DryRun
    Print the plan and exit without downloading or writing anything.

.PARAMETER Force
    Reinstall even when the pinned version already runs.

.PARAMETER VerboseOutput
    Print extra diagnostics.

.EXAMPLE
    .\scripts\install-mdbook.ps1

.EXAMPLE
    .\scripts\install-mdbook.ps1 -Version 0.5.4 -VerboseOutput
#>
[CmdletBinding()]
param(
    [string]$Version = '0.5.4',
    [switch]$DryRun,
    [switch]$Force,
    [switch]$VerboseOutput
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$Repo = 'rust-lang/mdBook'
$InstallDir = Join-Path $env:LOCALAPPDATA 'Programs\mdbook'
$ExePath = Join-Path $InstallDir 'mdbook.exe'
$TempDir = Join-Path $env:TEMP ("mdbook-install-" + [Guid]::NewGuid().ToString('N'))

# SHA256 of the Windows release asset, computed from the GitHub release
# download on 2026-12-19. mdBook releases have no SHA256SUMS asset.
$PinnedSha256 = @{
    '0.5.4' = '8a6b2421aa522de06d746871d2b8fff9c8d71773467e310a4516d2566e7f2de4'
}

function Write-Step {
    param([string]$Message)
    Write-Host "[mdbook] $Message"
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[mdbook] WARN: $Message" -ForegroundColor Yellow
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

$assetName = "mdbook-v$Version-x86_64-pc-windows-msvc.zip"
$baseUrl = "https://github.com/$Repo/releases/download/v$Version"

Write-Step "Repo:        $Repo"
Write-Step "Version:     $Version"
Write-Step "Asset:       $assetName"
Write-Step "Install dir: $InstallDir"

$installed = Get-InstalledVersion
if ($installed -eq $Version -and -not $Force) {
    Write-Step "mdbook $installed already installed - verifying only"
    $changedPath = Ensure-UserPath -Directory $InstallDir
    if ($changedPath) {
        Write-Warn "A new terminal is required before 'mdbook' resolves from PATH."
    }
    & $ExePath --version
    exit 0
}
if ($installed) {
    Write-Step "Replacing installed version $installed with pinned $Version"
}

if (-not $PinnedSha256.ContainsKey($Version)) {
    Write-Warn "No pinned SHA256 for version $Version. Add it to `$PinnedSha256 in this script before installing."
    throw "Refusing to install an unverified mdBook release ($Version)."
}
$expected = $PinnedSha256[$Version].ToLowerInvariant()

if ($DryRun) {
    Write-Step "DRY RUN - would download $baseUrl/$assetName"
    Write-Step "DRY RUN - would verify SHA256 $expected"
    Write-Step "DRY RUN - would extract to $InstallDir and register it on User PATH"
    exit 0
}

New-Item -ItemType Directory -Path $TempDir -Force | Out-Null
try {
    $zipPath = Join-Path $TempDir $assetName

    Write-Step "Downloading $assetName (about 4 MB)"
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
        $nested = Get-ChildItem -LiteralPath $InstallDir -Recurse -Filter 'mdbook.exe' -File | Select-Object -First 1
        if (-not $nested) {
            throw "Archive did not contain mdbook.exe. Check the extracted files in $InstallDir"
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
    Write-Warn "A new terminal is required before 'mdbook' resolves from PATH."
}
Write-Step 'Build a book: cd <book-dir>; mdbook init; mdbook serve --open   (output: book/)'
exit 0
