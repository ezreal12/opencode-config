#Requires -Version 5.1
<#
.SYNOPSIS
    Install the keyless OpenDeepWiki agent fork for host-native use.

.DESCRIPTION
    Clones ezreal12/opendeepwiki-agent (MIT fork of AIDotNet/OpenDeepWiki v2.0.6)
    at a pinned commit into
      %USERPROFILE%\.opendeepwiki-agent
    publishes the .NET 10 backend into
      %USERPROFILE%\.opendeepwiki-agent\publish
    and writes the keyless launcher
      %USERPROFILE%\.opendeepwiki-agent\data\run-opendeepwiki-agent.ps1

    The launcher uses the host OpenCode CLI through the fork's OpenCodeCli
    provider; no OpenDeepWiki LLM API key is required or written. By default the
    installer starts the backend in the background and waits for
    http://127.0.0.1:5265/health.

    ASCII only. PowerShell 5.1 compatible.

.PARAMETER Ref
    Commit SHA, tag or branch to install. Default is the verified fork commit
    54e956c889e22da773cf971db3f20852fc978fd2. For a full SHA the checked-out
    HEAD is verified against the requested SHA.

.PARAMETER InstallDir
    Install directory. Default %USERPROFILE%\.opendeepwiki-agent.

.PARAMETER DryRun
    Print the plan and exit without cloning, building or starting anything.

.PARAMETER SkipBuild
    Do not run dotnet publish. The existing publish\OpenDeepWiki.dll must exist.

.PARAMETER ForceBuild
    Run dotnet publish even when the publish output matches the checked-out commit.

.PARAMETER NoStart
    Do not start the service after installation.

.PARAMETER VerboseOutput
    Print extra diagnostics.

.EXAMPLE
    .\scripts\install-opendeepwiki-agent.ps1

.EXAMPLE
    .\scripts\install-opendeepwiki-agent.ps1 -Ref main -ForceBuild -VerboseOutput
#>
[CmdletBinding()]
param(
    [string]$Ref = '54e956c889e22da773cf971db3f20852fc978fd2',
    [string]$InstallDir = '',
    [switch]$DryRun,
    [switch]$SkipBuild,
    [switch]$ForceBuild,
    [switch]$NoStart,
    [switch]$VerboseOutput
)

$ErrorActionPreference = 'Stop'

$RepoUrl = 'https://github.com/ezreal12/opendeepwiki-agent.git'
$DefaultPort = 5265

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
    if ([string]::IsNullOrWhiteSpace($userHome)) {
        Write-Host '[opendeepwiki-agent] FAIL: cannot resolve user home directory.' -ForegroundColor Red
        exit 1
    }
    $InstallDir = Join-Path $userHome '.opendeepwiki-agent'
}

$PublishDir = Join-Path $InstallDir 'publish'
$DataDir = Join-Path $InstallDir 'data'
$PublishDll = Join-Path $PublishDir 'OpenDeepWiki.dll'
$InstallMarker = Join-Path $DataDir 'install.json'
$LauncherPath = Join-Path $DataDir 'run-opendeepwiki-agent.ps1'
$BaseUrl = "http://127.0.0.1:$DefaultPort"

function Write-Step {
    param([string]$Message)
    Write-Host "[opendeepwiki-agent] $Message"
}

function Write-Warn {
    param([string]$Message)
    Write-Host "[opendeepwiki-agent] WARN: $Message" -ForegroundColor Yellow
}

function Fail {
    param([string]$Message)
    Write-Host "[opendeepwiki-agent] FAIL: $Message" -ForegroundColor Red
    exit 1
}

$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) {
    Fail 'git is not installed or not on PATH.'
}

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnet) {
    Fail 'dotnet is not installed or not on PATH (.NET 10 SDK is required).'
}

try {
    $dotnetVersion = (& dotnet --version 2>&1 | Select-Object -First 1).ToString().Trim()
} catch {
    $dotnetVersion = ''
}
if ($dotnetVersion -notmatch '^10\.') {
    Fail "dotnet 10.x is required but found '$dotnetVersion'."
}

Write-Step "Repo:        $RepoUrl"
Write-Step "Ref:         $Ref"
Write-Step "Install dir: $InstallDir"
Write-Step "Publish dir: $PublishDir"
Write-Step "dotnet:      $dotnetVersion"

if ($DryRun) {
    Write-Step "DRY RUN - would clone or update $RepoUrl at $Ref into $InstallDir"
    Write-Step "DRY RUN - would run dotnet publish src\OpenDeepWiki\OpenDeepWiki.csproj -c Release -o $PublishDir"
    Write-Step "DRY RUN - would write $LauncherPath"
    if ($NoStart) {
        Write-Step 'DRY RUN - would not start the service (-NoStart)'
    } else {
        Write-Step "DRY RUN - would start the service and wait for $BaseUrl/health"
    }
    exit 0
}

# --- 1. Clone or update the fork at the requested ref -----------------------
if (Test-Path -LiteralPath (Join-Path $InstallDir '.git')) {
    Write-Step "using existing clone: $InstallDir"
    $originUrl = (& git -C $InstallDir remote get-url origin 2>$null | Out-String).Trim()
    if ($originUrl -notmatch 'opendeepwiki-agent') {
        Fail "existing clone origin is not opendeepwiki-agent: $originUrl"
    }
    $dirty = (& git -C $InstallDir status --porcelain --untracked-files=no 2>$null | Out-String).Trim()
    if ($dirty) {
        Fail "working tree has uncommitted tracked changes: $InstallDir. Clean it and retry."
    }
    & git -C $InstallDir fetch --tags --prune origin
    if ($LASTEXITCODE -ne 0) {
        Fail "git fetch failed (exit $LASTEXITCODE). For the private repo run 'gh auth login' or configure git credentials."
    }
} else {
    if (Test-Path -LiteralPath $InstallDir) {
        $existing = @(Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
        if ($existing.Count -gt 0) {
            Fail "InstallDir exists but is not a git clone: $InstallDir"
        }
    }
    Write-Step "cloning $RepoUrl (depth 1) ..."
    & git clone --depth 1 $RepoUrl $InstallDir
    & git clone $RepoUrl $InstallDir
    if ($LASTEXITCODE -ne 0) {
        Fail "git clone failed (exit $LASTEXITCODE). For the private repo run 'gh auth login' or configure git credentials."
    }
}

$isFullSha = ($Ref -match '^[0-9a-fA-F]{40}$')
if ($isFullSha) {
    & git -C $InstallDir cat-file -e ($Ref + '^{commit}') 2>$null
    if ($LASTEXITCODE -ne 0) {
        & git -C $InstallDir fetch --depth 1 origin $Ref
        if ($LASTEXITCODE -ne 0) {
            Fail "cannot fetch requested commit $Ref from $RepoUrl"
        }
    }
    & git -C $InstallDir checkout --detach $Ref
    if ($LASTEXITCODE -ne 0) {
        Fail "git checkout $Ref failed (exit $LASTEXITCODE)"
    }
} else {
    & git -C $InstallDir fetch --depth 1 origin $Ref 2>$null
    if ($LASTEXITCODE -eq 0) {
        & git -C $InstallDir checkout --detach FETCH_HEAD
    } else {
        & git -C $InstallDir checkout --detach $Ref
    }
    if ($LASTEXITCODE -ne 0) {
        Fail "git checkout $Ref failed (exit $LASTEXITCODE)"
    }
}

$headSha = (& git -C $InstallDir rev-parse HEAD 2>$null | Out-String).Trim()
if (-not $headSha) {
    Fail 'cannot resolve HEAD after checkout.'
}
if ($isFullSha -and ($headSha.ToLowerInvariant() -ne $Ref.ToLowerInvariant())) {
    Fail "HEAD mismatch: requested $Ref but HEAD is $headSha"
}
Write-Step "HEAD: $headSha"

$projectPath = Join-Path $InstallDir 'src\OpenDeepWiki\OpenDeepWiki.csproj'
if (-not (Test-Path -LiteralPath $projectPath)) {
    Fail "backend project not found after checkout: $projectPath"
}

# --- 2. Publish the host-native backend ------------------------------------
New-Item -ItemType Directory -Path $PublishDir -Force | Out-Null
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null

$previousHead = ''
if (Test-Path -LiteralPath $InstallMarker) {
    try {
        $previous = Get-Content -LiteralPath $InstallMarker -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($previous -and $previous.commit) { $previousHead = [string]$previous.commit }
    } catch {
        $previousHead = ''
    }
}

$needsBuild = (-not $SkipBuild) -and ($ForceBuild -or (-not (Test-Path -LiteralPath $PublishDll)) -or ($previousHead -ne $headSha))
if ($SkipBuild -and (-not (Test-Path -LiteralPath $PublishDll))) {
    Fail "-SkipBuild requested but publish output is missing: $PublishDll"
}
if ($needsBuild) {
    Write-Step "publishing backend (Release) -> $PublishDir"
    & dotnet publish $projectPath -c Release -o $PublishDir --nologo
    if (($LASTEXITCODE -ne 0) -or (-not (Test-Path -LiteralPath $PublishDll))) {
        Fail "dotnet publish failed (exit $LASTEXITCODE)"
    }
    Write-Step 'publish completed'
} else {
    Write-Step "publish output is current for $headSha"
}

# --- 3. Write the keyless launcher -----------------------------------------
$launcher = @'
param(
    [int]$Port = 5265,
    [int]$TimeoutSeconds = 120,
    [switch]$Foreground
)
$ErrorActionPreference = 'Stop'
$DataDir = $PSScriptRoot
$Root = Split-Path -Parent $DataDir
$PublishDir = Join-Path $Root 'publish'
$Dll = Join-Path $PublishDir 'OpenDeepWiki.dll'
if (-not (Test-Path -LiteralPath $Dll)) {
    Write-Host "[opendeepwiki-agent] FAIL: $Dll not found. Run scripts/install-opendeepwiki-agent.ps1 again."
    exit 1
}
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Write-Host '[opendeepwiki-agent] FAIL: dotnet is not installed or not on PATH.'
    exit 1
}
$BaseUrl = "http://127.0.0.1:$Port"
function Test-AgentHealth {
    try {
        $r = Invoke-WebRequest -Uri ($BaseUrl + '/health') -UseBasicParsing -TimeoutSec 2
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}
if (Test-AgentHealth) {
    Write-Host "[opendeepwiki-agent] already healthy at $BaseUrl"
    exit 0
}
New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
$repos = Join-Path $DataDir 'repositories'
New-Item -ItemType Directory -Path $repos -Force | Out-Null
$db = Join-Path $DataDir 'opendeepwiki.db'
$env:ASPNETCORE_ENVIRONMENT = 'Production'
$env:ASPNETCORE_URLS = $BaseUrl
$env:Database__Type = 'sqlite'
$env:ConnectionStrings__Default = 'Data Source=' + $db
$env:DB_TYPE = 'sqlite'
$env:CONNECTION_STRING = 'Data Source=' + $db
$env:REPOSITORIES_DIRECTORY = $repos
if ([string]::IsNullOrWhiteSpace($env:JWT_SECRET_KEY)) {
    $env:JWT_SECRET_KEY = 'OpenDeepWiki-Agent-Local-Only-Secret-Key-Change-For-Production-2026'
}
$env:CHAT_REQUEST_TYPE = 'OpenCodeCli'
$env:CHAT_MODEL = ''
$env:CHAT_API_KEY = ''
$env:WIKI_CATALOG_REQUEST_TYPE = 'OpenCodeCli'
$env:WIKI_CATALOG_MODEL = ''
$env:WIKI_CATALOG_API_KEY = ''
$env:WIKI_CONTENT_REQUEST_TYPE = 'OpenCodeCli'
$env:WIKI_CONTENT_MODEL = ''
$env:WIKI_CONTENT_API_KEY = ''
$env:WIKI_TRANSLATION_REQUEST_TYPE = 'OpenCodeCli'
$env:WIKI_TRANSLATION_MODEL = ''
$env:WIKI_TRANSLATION_API_KEY = ''
$env:AGENT_CLI_OPENCODE_AGENT = 'opendeepwiki'
if ($Foreground) {
    Set-Location -LiteralPath $PublishDir
    & dotnet $Dll
    exit $LASTEXITCODE
}
$outLog = Join-Path $DataDir 'server.out.log'
$errLog = Join-Path $DataDir 'server.err.log'
$proc = Start-Process -FilePath 'dotnet' -ArgumentList ('"' + $Dll + '"') -WorkingDirectory $PublishDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
Set-Content -LiteralPath (Join-Path $DataDir 'server.pid') -Value $proc.Id -Encoding ASCII -NoNewline
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) {
        Write-Host "[opendeepwiki-agent] exited early with code $($proc.ExitCode)"
        if (Test-Path -LiteralPath $errLog) {
            Get-Content -LiteralPath $errLog -Tail 20 | ForEach-Object { Write-Host $_ }
        }
        exit 1
    }
    if (Test-AgentHealth) {
        Write-Host "[opendeepwiki-agent] started pid=$($proc.Id) url=$BaseUrl"
        exit 0
    }
}
Write-Host "[opendeepwiki-agent] health check timed out after $TimeoutSeconds s. See $errLog"
exit 1
'@

Set-Content -LiteralPath $LauncherPath -Value $launcher -Encoding ASCII
Write-Step "wrote launcher: $LauncherPath"

$marker = [pscustomobject]@{
    id = 'opendeepwiki-agent'
    repo = $RepoUrl
    ref = $Ref
    commit = $headSha
    installedAt = (Get-Date).ToString('o')
    port = $DefaultPort
    mcpUrl = "$BaseUrl/api/mcp"
    providers = @('OpenCodeCli')
}
Set-Content -LiteralPath $InstallMarker -Value ($marker | ConvertTo-Json -Depth 4) -Encoding ASCII
Write-Step "wrote install marker: $InstallMarker"

if (-not (Get-Command opencode -ErrorAction SilentlyContinue)) {
    Write-Warn 'opencode CLI is not on PATH; OpenCodeCli provider calls need opencode on the host PATH.'
}

# --- 4. Start the service and require health --------------------------------
if (-not $NoStart) {
    Write-Step 'starting host-native service ...'
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $LauncherPath
    if ($LASTEXITCODE -ne 0) {
        Fail "service did not become healthy. See $DataDir\server.err.log"
    }
} else {
    Write-Step 'service not started (-NoStart)'
}

Write-Step 'OK'
Write-Host ''
Write-Host 'Next:'
Write-Host "  Health : $BaseUrl/health"
Write-Host "  MCP    : $BaseUrl/api/mcp   (repo-scoped: /api/mcp/{owner}/{repo})"
Write-Host "  Start  : powershell -NoProfile -ExecutionPolicy Bypass -File `"$LauncherPath`""
Write-Host '  Global : opencode.jsonc mcp.opendeepwiki-agent -> http://127.0.0.1:5265/api/mcp (auto-start plugin: opendeepwiki-agent-autostart.js)'
Write-Host '  Apply  : .\scripts\deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config'
Write-Host '  Verify : .\scripts\deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config -Verify'
exit 0
