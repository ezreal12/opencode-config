#Requires -Version 5.1
<#
.SYNOPSIS
    Install the open-source graphify CLI + MCP server and confirm graphify-mcp is reachable.

.DESCRIPTION
    Installs the PyPI package "graphifyy[mcp]" at one pinned version as an isolated
    uv tool. Idempotent: when the pinned version is already installed the script
    skips the install and only verifies.

    Two commands are created:
      graphify      - the CLI (extract / query / path / explain / update)
      graphify-mcp  - the MCP server (graphify.serve) that OpenCode starts through
                      opencode.jsonc mcp.graphify

    Code parsing is local tree-sitter AST parsing: no LLM, no API key, nothing
    leaves the machine. Documents, PDFs, images and video use the assistant model
    only when you explicitly ask for them.

    ASCII only. No BOM. PowerShell 5.1 compatible.

.PARAMETER Version
    PyPI version to pin. Default 0.9.119 (checked 2026-11-25).

.PARAMETER DryRun
    Print the plan and exit without installing.
#
.PARAMETER AllowLlm
    Skip the GRAPHIFY_BACKEND=none policy and leave the user environment variable untouched.

.EXAMPLE
    .\scripts\install-graphify.ps1

.EXAMPLE
    .\scripts\install-graphify.ps1 -Version 0.9.119 -VerboseOutput
#>

[CmdletBinding()]
param(
    [string]$Version = '0.9.119',
    [switch]$DryRun,
    [switch]$VerboseOutput,
    [switch]$AllowLlm
)

$ErrorActionPreference = 'Continue'

$Package = "graphifyy[mcp]==$Version"
$UvBinDir = Join-Path $env:USERPROFILE '.local\bin'

function Write-Step {
    param([string]$Message)
    Write-Host "[graphify] $Message"
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[graphify] WARN: $Message" -ForegroundColor Yellow
}

function Write-Fail {
    param([string]$Message)
    Write-Host "[graphify] FAIL: $Message" -ForegroundColor Red
}

function Update-PathFromEnvironment {
    # A freshly installed uv tool lands in %USERPROFILE%\.local\bin, which the
    # current process does not see until PATH is rebuilt. Same approach as
    # install-ripgrep.ps1 and install-omo.ps1.
    $userPath = [Environment]::GetEnvironmentVariable('PATH', 'User')
    $machinePath = [Environment]::GetEnvironmentVariable('PATH', 'Machine')
    $env:Path = "$userPath;$machinePath"
}

function Set-LlmOffPolicy {
    # graphify is LLM-free by design here. GRAPHIFY_BACKEND=none makes an
    # explicit choice that wins over API-key auto-detection, so extract skips
    # every semantic (docs/PDF/image/video) call and cluster/label keep
    # "Community N" placeholders instead of naming them with a model.
    # Verified in llm.py (disable sentinels, auto-detect precedence) and
    # cli.py (skips LLM work and indexes code only).
    $current = [Environment]::GetEnvironmentVariable('GRAPHIFY_BACKEND', 'User')
    if ($current -eq 'none') {
        Write-Step 'GRAPHIFY_BACKEND=none already set (User); LLM features off'
    } else {
        [Environment]::SetEnvironmentVariable('GRAPHIFY_BACKEND', 'none', 'User')
        Write-Step "GRAPHIFY_BACKEND set to 'none' (User); LLM features off"
    }
    $env:GRAPHIFY_BACKEND = 'none'
    Write-Step '  To allow LLM features again: remove that variable, or run with -AllowLlm'
}

function Get-InstalledGraphifyVersion {
    $list = & uv tool list 2>$null | Out-String
    $m = [regex]::Match($list, 'graphifyy\s+v([0-9][0-9A-Za-z.\-]*)')
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}

# --- 1. Prerequisites -------------------------------------------------------
$uv = Get-Command uv -ErrorAction SilentlyContinue
if (-not $uv) {
    Write-Fail 'uv is not installed or not on PATH.'
    Write-Host '  Install uv first:'
    Write-Host '    irm https://astral.sh/uv/install.ps1 | iex        # Windows'
    Write-Host '    curl -LsSf https://astral.sh/uv/install.sh | sh   # macOS / Linux'
    Write-Host '  Then open a new terminal and re-run this script.'
    exit 1
}
if ($VerboseOutput) { Write-Step "uv: $($uv.Source)" }

# graphifyy requires Python >= 3.11.5,<3.15. Pin 3.12 so the resolve is
# deterministic; uv fetches a managed CPython when the host has none.
$pyOk = $false
foreach ($candidate in @('3.12', '3.13', '3.11')) {
    $probe = & uv python find $candidate 2>$null
    if ($LASTEXITCODE -eq 0 -and $probe) { $Python = $candidate; $pyOk = $true; break }
}
if (-not $pyOk) {
    Write-Warn 'No Python 3.11.5-3.14 found locally; uv will download a managed 3.12.'
    $Python = '3.12'
}
if ($VerboseOutput) { Write-Step "python: $Python" }

# --- 2. Install -------------------------------------------------------------
$installed = Get-InstalledGraphifyVersion
Write-Step "target: $Package (installed: $(if ($installed) { $installed } else { 'none' }))"

if ($DryRun) {
    Write-Step "DRY RUN: would run -> uv tool install `"$Package`" --python $Python --force"
    exit 0
}

if ($installed -eq $Version) {
    Write-Step "already installed at $Version; skipping install"
} else {
    Write-Step "installing $Package ..."
    & uv tool install $Package --python $Python --force
    if ($LASTEXITCODE -ne 0) {
        Write-Fail "uv tool install failed (exit $LASTEXITCODE)"
        exit 1
    }
    Update-PathFromEnvironment
}

# --- 3. Verify --------------------------------------------------------------
if (-not (Test-Path -LiteralPath $UvBinDir)) {
    Write-Warn "$UvBinDir does not exist; uv may have used a different tool bin dir."
}

$mcp = Get-Command graphify-mcp -ErrorAction SilentlyContinue
if (-not $mcp) {
    Write-Fail 'graphify-mcp is not on PATH.'
    Write-Host "  It should be at $UvBinDir\graphify-mcp.exe"
    Write-Host '  Add the directory to PATH, or open a new terminal (uv tool update-shell).'
    exit 1
}

# graphify-mcp writes its usage block to the stream below; capture both because
# PowerShell can surface native stderr as an error record.
$help = & $mcp.Source --help 2>&1 | Out-String
if ($help -notmatch 'Serve a graphify knowledge graph over MCP') {
    Write-Fail 'graphify-mcp --help did not print the expected usage block.'
    Write-Host $help
    exit 1
}

$cli = Get-Command graphify -ErrorAction SilentlyContinue
if ($cli) {
    $cliVersion = (& $cli.Source --version 2>&1 | Out-String).Trim()
    Write-Step "graphify:  $($cli.Source) ($cliVersion)"
} else {
    Write-Warn 'graphify CLI not on PATH (graphify-mcp is; MCP will still work).'
}
Write-Step "graphify-mcp: $($mcp.Source)"

# --- 4. Next steps ----------------------------------------------------------
if (-not $AllowLlm) {
    Set-LlmOffPolicy
} else {
    Write-Warn '-AllowLlm: GRAPHIFY_BACKEND left untouched; LLM features stay available'
}

Write-Step 'OK'
Write-Host ''
Write-Host 'Next:'
Write-Host '  1. Build a graph for a project (local AST parse, no API key):'
Write-Host '       graphify extract . --code-only'
Write-Host '       graphify cluster-only . --no-label'
Write-Host '     Writes graphify-out/graph.json, GRAPH_REPORT.md and graph.html'
Write-Host '  2. Restart OpenCode so mcp.graphify loads (config is read once at startup)'
Write-Host '  3. Check it:  opencode mcp list'
exit 0
