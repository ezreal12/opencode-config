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
    e4068d0fb3aff95c1ea81bcb0547af3fee040305. For a full SHA the checked-out
    HEAD is verified against the requested SHA.

.PARAMETER InstallDir
    Install directory. Default %USERPROFILE%\.opendeepwiki-agent.

.PARAMETER Port
    Local HTTP port for the backend and install marker. Default 5265. The
    launcher default, install.json port, and start port all use this value.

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
    [string]$Ref = 'e4068d0fb3aff95c1ea81bcb0547af3fee040305',
    [string]$InstallDir = '',
    [int]$Port = 5265,
    [switch]$DryRun,
    [switch]$SkipBuild,
    [switch]$ForceBuild,
    [switch]$NoStart,
    [switch]$VerboseOutput
)

$ErrorActionPreference = 'Stop'

$RepoUrl = 'https://github.com/ezreal12/opendeepwiki-agent.git'
$ScriptDir = $PSScriptRoot
$PatchPath = Join-Path (Join-Path $ScriptDir 'patches') 'opendeepwiki-agent-fixes.patch'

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

if (($Port -lt 1) -or ($Port -gt 65535)) {
    Fail "invalid -Port value: $Port (expected 1..65535)"
}

$BaseUrl = "http://127.0.0.1:$Port"

function Invoke-External {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [string]$WorkingDirectory = ''
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        $psi.WorkingDirectory = $WorkingDirectory
    }
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true
    $argParts = @()
    foreach ($arg in $Arguments) {
        if ($arg -match '[\s"]') {
            $argParts += '"' + ($arg -replace '"', '\"') + '"'
        } else {
            $argParts += $arg
        }
    }
    $psi.Arguments = ($argParts -join ' ')
    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        if (-not $proc.Start()) {
            return [pscustomobject]@{ ExitCode = -1; StdOut = ''; StdErr = 'failed to start process'; Text = 'failed to start process' }
        }
        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()
        $proc.WaitForExit()
        $stdout = $stdoutTask.Result
        $stderr = $stderrTask.Result
        $text = (($stdout + "`n" + $stderr).Trim())
        return [pscustomobject]@{
            ExitCode = $proc.ExitCode
            StdOut = $stdout.Trim()
            StdErr = $stderr.Trim()
            Text = $text
        }
    } catch {
        return [pscustomobject]@{ ExitCode = -1; StdOut = ''; StdErr = $_.Exception.Message; Text = $_.Exception.Message }
    } finally {
        $proc.Dispose()
    }
}

function Test-Health {
    try {
        $r = Invoke-WebRequest -Uri ($BaseUrl + '/health') -UseBasicParsing -TimeoutSec 2
        return ($r.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Start-DetachedProcess {
    param(
        [string]$CommandLine,
        [string]$WorkingDirectory = ''
    )
    try {
        $createArgs = @{ CommandLine = $CommandLine }
        if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
            $createArgs.CurrentDirectory = $WorkingDirectory
        }
        $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $createArgs -ErrorAction Stop
        if ($created.ReturnValue -ne 0) {
            Fail "Win32_Process.Create failed (return $($created.ReturnValue))"
        }
        return [int]$created.ProcessId
    } catch {
        Fail "cannot start detached process: $($_.Exception.Message)"
    }
}

$git = Get-Command git -ErrorAction SilentlyContinue
if (-not $git) {
    Fail 'git is not installed or not on PATH.'
}
$gitExe = $git.Source

$dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
if (-not $dotnet) {
    Fail 'dotnet is not installed or not on PATH (.NET 10 SDK is required).'
}
$dotnetExe = $dotnet.Source

function Invoke-Git {
    param(
        [string]$WorkingDirectory,
        [string[]]$Arguments
    )
    if ([string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        return Invoke-External -FilePath $gitExe -Arguments $Arguments
    }
    return Invoke-External -FilePath $gitExe -Arguments $Arguments -WorkingDirectory $WorkingDirectory
}

$dotnetVersionResult = Invoke-External -FilePath $dotnetExe -Arguments @('--version')
if ($dotnetVersionResult.ExitCode -ne 0) {
    Fail "dotnet --version failed (exit $($dotnetVersionResult.ExitCode)): $($dotnetVersionResult.Text)"
}
$dotnetVersion = (($dotnetVersionResult.StdOut -split "`r?`n") | Select-Object -First 1).Trim()
if ($dotnetVersion -notmatch '^10\.') {
    Fail "dotnet 10.x is required but found '$dotnetVersion'."
}

Write-Step "Repo:        $RepoUrl"
Write-Step "Ref:         $Ref"
Write-Step "Install dir: $InstallDir"
Write-Step "Publish dir: $PublishDir"
Write-Step "Port:        $Port"
Write-Step "dotnet:      $dotnetVersion"

if ($DryRun) {
    Write-Step "DRY RUN - would clone or update $RepoUrl at $Ref into $InstallDir"
    Write-Step "DRY RUN - would run dotnet publish src\OpenDeepWiki\OpenDeepWiki.csproj -c Release -o $PublishDir"
    Write-Step "DRY RUN - would write $LauncherPath (default port $Port)"
    if ($NoStart) {
        Write-Step 'DRY RUN - would not start the service (-NoStart)'
    } else {
        Write-Step "DRY RUN - would restart the service and wait for $BaseUrl/health"
    }
    exit 0
}

# --- 0. Inspect the previous marker (no silent fallback on corrupt state) ----
$previousHead = ''
if (Test-Path -LiteralPath $InstallMarker) {
    try {
        $previous = Get-Content -LiteralPath $InstallMarker -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    } catch {
        Fail "cannot parse existing install marker ${InstallMarker}: $($_.Exception.Message)"
    }
    if (-not $previous -or [string]::IsNullOrWhiteSpace([string]$previous.commit)) {
        Fail "existing install marker is missing 'commit': $InstallMarker"
    }
    $previousHead = [string]$previous.commit
    $markerPort = $null
    if ($previous.PSObject.Properties.Name -contains 'port') {
        try {
            $markerPort = [int]$previous.port
        } catch {
            Fail "existing install marker has invalid 'port' in ${InstallMarker}: $($_.Exception.Message)"
        }
        if (($markerPort -lt 1) -or ($markerPort -gt 65535)) {
            Fail "existing install marker has out-of-range 'port' ($markerPort) in $InstallMarker"
        }
    }
    if ($null -eq $markerPort) {
        Write-Step "migrating install marker: missing port -> $Port"
    } elseif ($markerPort -ne $Port) {
        Write-Step "migrating install marker port $markerPort -> $Port"
    }
}

# --- 1. Clone or update the fork at the requested ref -----------------------
if (Test-Path -LiteralPath (Join-Path $InstallDir '.git')) {
    Write-Step "using existing clone: $InstallDir"
    $originResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('remote', 'get-url', 'origin')
    if ($originResult.ExitCode -ne 0) {
        Fail "cannot read existing clone origin (exit $($originResult.ExitCode)): $($originResult.Text)"
    }
    $originUrl = $originResult.StdOut
    if ($originUrl -notmatch 'opendeepwiki-agent') {
        Fail "existing clone origin is not opendeepwiki-agent: $originUrl"
    }
    if (Test-Path -LiteralPath $PatchPath -PathType Leaf) {
        $reverseCheck = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', '--reverse', '--check', $PatchPath)
        if ($reverseCheck.ExitCode -eq 0) {
            Write-Step "reversing previously applied patch before update: $PatchPath"
            $reverseApply = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', '--reverse', $PatchPath)
            if ($reverseApply.ExitCode -ne 0) {
                Fail "git apply --reverse failed for ${PatchPath} (exit $($reverseApply.ExitCode)): $($reverseApply.Text)"
            }
        }
    }
    $statusResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('status', '--porcelain', '--untracked-files=no')
    if ($statusResult.ExitCode -ne 0) {
        Fail "git status failed (exit $($statusResult.ExitCode)): $($statusResult.Text)"
    }
    if ($statusResult.StdOut) {
        Fail "working tree has uncommitted tracked changes: $InstallDir. Clean it and retry."
    }
    $fetchResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('fetch', '--tags', '--prune', 'origin')
    if ($fetchResult.ExitCode -ne 0) {
        Fail "git fetch failed (exit $($fetchResult.ExitCode)): $($fetchResult.Text). For the private repo run 'gh auth login' or configure git credentials."
    }
} else {
    if (Test-Path -LiteralPath $InstallDir) {
        $existing = @(Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
        if ($existing.Count -gt 0) {
            Fail "InstallDir exists but is not a git clone: $InstallDir"
        }
    }
    Write-Step "cloning $RepoUrl ..."
    $cloneResult = Invoke-Git -WorkingDirectory (Get-Location).Path -Arguments @('clone', $RepoUrl, $InstallDir)
    if ($cloneResult.ExitCode -ne 0) {
        Fail "git clone failed (exit $($cloneResult.ExitCode)): $($cloneResult.Text). For the private repo run 'gh auth login' or configure git credentials."
    }
}

$isFullSha = ($Ref -match '^[0-9a-fA-F]{40}$')
if ($isFullSha) {
    $catFileResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('cat-file', '-e', ($Ref + '^{commit}'))
    if ($catFileResult.ExitCode -ne 0) {
        $fetchRefResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('fetch', '--depth', '1', 'origin', $Ref)
        if ($fetchRefResult.ExitCode -ne 0) {
            Fail "cannot fetch requested commit $Ref from $RepoUrl (exit $($fetchRefResult.ExitCode)): $($fetchRefResult.Text)"
        }
    }
    $checkoutResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('checkout', '--detach', $Ref)
    if ($checkoutResult.ExitCode -ne 0) {
        Fail "git checkout $Ref failed (exit $($checkoutResult.ExitCode)): $($checkoutResult.Text)"
    }
} else {
    $branchFetchResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('fetch', '--depth', '1', 'origin', $Ref)
    if ($branchFetchResult.ExitCode -eq 0) {
        $checkoutResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('checkout', '--detach', 'FETCH_HEAD')
    } else {
        $checkoutResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('checkout', '--detach', $Ref)
    }
    if ($checkoutResult.ExitCode -ne 0) {
        Fail "git checkout $Ref failed (exit $($checkoutResult.ExitCode)): $($checkoutResult.Text)"
    }
}

$revResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('rev-parse', 'HEAD')
if ($revResult.ExitCode -ne 0) {
    Fail "cannot resolve HEAD after checkout (exit $($revResult.ExitCode)): $($revResult.Text)"
}
$headSha = $revResult.StdOut
if (-not $headSha) {
    Fail 'cannot resolve HEAD after checkout.'
}
if ($isFullSha -and ($headSha.ToLowerInvariant() -ne $Ref.ToLowerInvariant())) {
    Fail "HEAD mismatch: requested $Ref but HEAD is $headSha"
}
Write-Step "HEAD: $headSha"

# --- 1b. Apply local opencode-config patch fixes (fail-closed) --------------
if (Test-Path -LiteralPath $PatchPath -PathType Leaf) {
    Write-Step "applying patch: $PatchPath"
    $patchCheckResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', '--check', $PatchPath)
    if ($patchCheckResult.ExitCode -ne 0) {
        Fail "git apply --check failed for ${PatchPath} (exit $($patchCheckResult.ExitCode)): $($patchCheckResult.Text)"
    }
    $patchApplyResult = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', $PatchPath)
    if ($patchApplyResult.ExitCode -ne 0) {
        Fail "git apply failed for ${PatchPath} (exit $($patchApplyResult.ExitCode)): $($patchApplyResult.Text)"
    }
    Write-Step "applied patch: $PatchPath"
} else {
    Write-Step "no local patch to apply: $PatchPath"
}

$projectPath = Join-Path $InstallDir 'src\OpenDeepWiki\OpenDeepWiki.csproj'
if (-not (Test-Path -LiteralPath $projectPath)) {
    Fail "backend project not found after checkout: $projectPath"
}

# --- 2. Publish the host-native backend ------------------------------------
try {
    New-Item -ItemType Directory -Path $PublishDir -Force -ErrorAction Stop | Out-Null
    New-Item -ItemType Directory -Path $DataDir -Force -ErrorAction Stop | Out-Null
} catch {
    Fail "cannot create install directories under $InstallDir : $($_.Exception.Message)"
}

$needsBuild = (-not $SkipBuild) -and ($ForceBuild -or (-not (Test-Path -LiteralPath $PublishDll)) -or ($previousHead -ne $headSha))
if ($SkipBuild -and (-not (Test-Path -LiteralPath $PublishDll))) {
    Fail "-SkipBuild requested but publish output is missing: $PublishDll"
}
if ($needsBuild) {
    Write-Step "publishing backend (Release) -> $PublishDir"
    $publishResult = Invoke-External -FilePath $dotnetExe -Arguments @('publish', $projectPath, '-c', 'Release', '-o', $PublishDir, '--nologo') -WorkingDirectory $InstallDir
    if ($VerboseOutput -and $publishResult.Text) {
        Write-Step "dotnet publish output:`n$($publishResult.Text)"
    }
    if ($publishResult.ExitCode -ne 0) {
        Fail "dotnet publish failed (exit $($publishResult.ExitCode)): $($publishResult.Text)"
    }
    if (-not (Test-Path -LiteralPath $PublishDll)) {
        Fail "dotnet publish did not produce $PublishDll"
    }
    Write-Step 'publish completed'
} else {
    Write-Step "publish output is current for $headSha"
}

# --- 3. Write the keyless launcher -----------------------------------------
$launcher = @'
param(
    [int]$Port = __PORT__,
    [int]$TimeoutSeconds = 120,
    [switch]$Foreground,
    [switch]$Restart
)
$ErrorActionPreference = 'Stop'
$DataDir = $PSScriptRoot
$Root = Split-Path -Parent $DataDir
$PublishDir = Join-Path $Root 'publish'
$Dll = Join-Path $PublishDir 'OpenDeepWiki.dll'
$PidFile = Join-Path $DataDir 'server.pid'

function Fail-Launcher {
    param([string]$Message)
    Write-Host "[opendeepwiki-agent] FAIL: $Message" -ForegroundColor Red
    exit 1
}

if (-not (Test-Path -LiteralPath $Dll)) {
    Fail-Launcher "$Dll not found. Run scripts/install-opendeepwiki-agent.ps1 again."
}
if (-not (Get-Command dotnet -ErrorAction SilentlyContinue)) {
    Fail-Launcher 'dotnet is not installed or not on PATH.'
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

function Get-RecordedAgentProcess {
    if (-not (Test-Path -LiteralPath $PidFile)) { return $null }
    $rawPid = ''
    try {
        $rawPid = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction Stop).Trim()
    } catch {
        Write-Host "[opendeepwiki-agent] WARN: cannot read $PidFile : $($_.Exception.Message)" -ForegroundColor Yellow
        return $null
    }
    if ($rawPid -notmatch '^\d+$') {
        Write-Host "[opendeepwiki-agent] WARN: invalid pid in $PidFile : '$rawPid'" -ForegroundColor Yellow
        return $null
    }
    return (Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue)
}

function Get-AgentProcesses {
    $found = @{}
    $recorded = Get-RecordedAgentProcess
    if ($recorded) { $found[$recorded.Id] = $recorded }
    $enumError = ''
    try {
        $procs = Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" -ErrorAction Stop
        foreach ($wp in $procs) {
            $cmd = [string]$wp.CommandLine
            if ($cmd -and ($cmd.IndexOf($Dll, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                $p = Get-Process -Id ([int]$wp.ProcessId) -ErrorAction SilentlyContinue
                if ($p) { $found[$p.Id] = $p }
            }
        }
    } catch {
        $enumError = $_.Exception.Message
        Write-Host "[opendeepwiki-agent] WARN: cannot enumerate dotnet processes: $enumError" -ForegroundColor Yellow
    }
    return [pscustomobject]@{ Processes = @($found.Values); EnumerationError = $enumError }
}

function Stop-AgentInstance {
    $result = Get-AgentProcesses
    $targets = @($result.Processes)
    if ($targets.Count -eq 0) {
        if (Test-AgentHealth) {
            $extra = ''
            if ($result.EnumerationError) { $extra = " (process enumeration error: $($result.EnumerationError))" }
            Fail-Launcher "service is healthy at $BaseUrl but no matching local dotnet process was found for $Dll$extra"
        }
        return
    }
    foreach ($p in $targets) {
        try {
            Stop-Process -Id $p.Id -ErrorAction Stop
            Write-Host "[opendeepwiki-agent] stopping pid=$($p.Id)"
        } catch {
            Fail-Launcher "cannot stop pid=$($p.Id): $($_.Exception.Message)"
        }
    }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        $alive = @()
        foreach ($p in $targets) {
            $q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
            if ($q) { $alive += $q }
        }
        if ($alive.Count -eq 0) { break }
        Start-Sleep -Milliseconds 300
    }
    foreach ($p in $targets) {
        $q = Get-Process -Id $p.Id -ErrorAction SilentlyContinue
        if ($q) {
            try {
                Stop-Process -Id $q.Id -Force -ErrorAction Stop
                Write-Host "[opendeepwiki-agent] force-stopped pid=$($q.Id)"
            } catch {
                Fail-Launcher "cannot force-stop pid=$($q.Id): $($_.Exception.Message)"
            }
        }
    }
    $deadline = (Get-Date).AddSeconds(15)
    while ((Get-Date) -lt $deadline) {
        if (-not (Test-AgentHealth)) { break }
        Start-Sleep -Milliseconds 300
    }
    if (Test-AgentHealth) {
        Fail-Launcher "service at $BaseUrl is still healthy after stopping the old process"
    }
    if (Test-Path -LiteralPath $PidFile) {
        try {
            Remove-Item -LiteralPath $PidFile -Force -ErrorAction Stop
        } catch {
            Write-Host "[opendeepwiki-agent] WARN: cannot remove stale $PidFile : $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}

function Get-JwtSecret {
    if (-not [string]::IsNullOrWhiteSpace($env:JWT_SECRET_KEY)) {
        return $env:JWT_SECRET_KEY
    }
    $secretPath = Join-Path $DataDir 'jwt_secret.txt'
    if (Test-Path -LiteralPath $secretPath) {
        try {
            $existing = (Get-Content -LiteralPath $secretPath -Raw -Encoding UTF8 -ErrorAction Stop).Trim()
        } catch {
            Fail-Launcher "cannot read JWT secret file $secretPath : $($_.Exception.Message)"
        }
        if ([string]::IsNullOrWhiteSpace($existing)) {
            Fail-Launcher "JWT secret file is empty: $secretPath"
        }
        return $existing
    }
    try {
        New-Item -ItemType Directory -Path $DataDir -Force -ErrorAction Stop | Out-Null
        $bytes = New-Object byte[] 48
        $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
        try {
            $rng.GetBytes($bytes)
        } finally {
            $rng.Dispose()
        }
        $generated = [Convert]::ToBase64String($bytes)
        Set-Content -LiteralPath $secretPath -Value $generated -Encoding ASCII -NoNewline -ErrorAction Stop
        Write-Host "[opendeepwiki-agent] generated per-install JWT secret: $secretPath"
        return $generated
    } catch {
        Fail-Launcher "cannot generate JWT secret at $secretPath : $($_.Exception.Message)"
    }
}

if ((-not $Restart) -and (-not $Foreground) -and (Test-AgentHealth)) {
    $recorded = Get-RecordedAgentProcess
    if ($recorded) {
        Write-Host "[opendeepwiki-agent] already running pid=$($recorded.Id) at $BaseUrl"
        exit 0
    }
    Fail-Launcher "service is healthy at $BaseUrl but $PidFile does not record a live process; use -Restart or free the port"
}

New-Item -ItemType Directory -Path $DataDir -Force | Out-Null
$repos = Join-Path $DataDir 'repositories'
New-Item -ItemType Directory -Path $repos -Force | Out-Null
$db = Join-Path $DataDir 'opendeepwiki.db'
$jwtSecret = Get-JwtSecret
if ($Restart) {
    Stop-AgentInstance
}

$env:ASPNETCORE_ENVIRONMENT = 'Production'
$env:ASPNETCORE_URLS = $BaseUrl
$env:Database__Type = 'sqlite'
$env:ConnectionStrings__Default = 'Data Source=' + $db
$env:DB_TYPE = 'sqlite'
$env:CONNECTION_STRING = 'Data Source=' + $db
$env:REPOSITORIES_DIRECTORY = $repos
$env:JWT_SECRET_KEY = $jwtSecret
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
try {
    $proc = Start-Process -FilePath 'dotnet' -ArgumentList ('"' + $Dll + '"') -WorkingDirectory $PublishDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru -ErrorAction Stop
} catch {
    Fail-Launcher "cannot start dotnet: $($_.Exception.Message)"
}
try {
    Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ASCII -NoNewline -ErrorAction Stop
} catch {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
    Fail-Launcher "cannot write pid file $PidFile : $($_.Exception.Message)"
}
$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) {
        Write-Host "[opendeepwiki-agent] FAIL: dotnet exited early with code $($proc.ExitCode)" -ForegroundColor Red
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
if (-not $proc.HasExited) {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
}
Write-Host "[opendeepwiki-agent] FAIL: health check timed out after $TimeoutSeconds s. See $errLog" -ForegroundColor Red
if (Test-Path -LiteralPath $errLog) {
    Get-Content -LiteralPath $errLog -Tail 20 | ForEach-Object { Write-Host $_ }
}
exit 1
'@

$launcher = $launcher.Replace('__PORT__', [string]$Port)
try {
    Set-Content -LiteralPath $LauncherPath -Value $launcher -Encoding ASCII -ErrorAction Stop
} catch {
    Fail "cannot write launcher ${LauncherPath}: $($_.Exception.Message)"
}
Write-Step "wrote launcher: $LauncherPath"

if (-not (Get-Command opencode -ErrorAction SilentlyContinue)) {
    Write-Warn 'opencode CLI is not on PATH; OpenCodeCli provider calls need opencode on the host PATH.'
}

# --- 4. Start or restart the service and require health ---------------------
if (-not $NoStart) {
    Write-Step 'restarting host-native service (detached via WMI) ...'
    $psExe = Join-Path $PSHOME 'powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
    $launcherCommand = '"{0}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" -Restart -Port {2}' -f $psExe, $LauncherPath, $Port
    $launcherPid = Start-DetachedProcess -CommandLine $launcherCommand -WorkingDirectory $InstallDir
    Write-Step "launcher pid=$launcherPid (detached via WMI)"
    $launcherDeadline = (Get-Date).AddSeconds(150)
    while ((Get-Date) -lt $launcherDeadline) {
        if (-not (Get-Process -Id $launcherPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
    }
    if (Get-Process -Id $launcherPid -ErrorAction SilentlyContinue) {
        try { Stop-Process -Id $launcherPid -Force -ErrorAction SilentlyContinue } catch { }
        Fail "launcher did not finish within 150s (pid=$launcherPid)."
    }
    if (-not (Test-Health)) {
        Fail "service did not become healthy after detached restart. See $DataDir\server.err.log"
    }
} else {
    Write-Step 'service not started (-NoStart)'
}

# Marker is written only after build, launcher write, and start/restart succeed.
$marker = [pscustomobject]@{
    id = 'opendeepwiki-agent'
    repo = $RepoUrl
    ref = $Ref
    commit = $headSha
    installedAt = (Get-Date).ToString('o')
    port = $Port
    mcpUrl = "$BaseUrl/api/mcp"
    providers = @('OpenCodeCli')
}
$markerTmp = $InstallMarker + '.tmp'
try {
    Set-Content -LiteralPath $markerTmp -Value ($marker | ConvertTo-Json -Depth 4) -Encoding ASCII -ErrorAction Stop
    Move-Item -LiteralPath $markerTmp -Destination $InstallMarker -Force -ErrorAction Stop
} catch {
    if (Test-Path -LiteralPath $markerTmp) { Remove-Item -LiteralPath $markerTmp -Force -ErrorAction SilentlyContinue }
    Fail "cannot write install marker ${InstallMarker}: $($_.Exception.Message)"
}
Write-Step "wrote install marker: $InstallMarker"

Write-Step 'OK'
Write-Host ''
Write-Host 'Next:'
Write-Host "  Health : $BaseUrl/health"
Write-Host "  MCP    : $BaseUrl/api/mcp   (repo-scoped: /api/mcp/{owner}/{repo})"
Write-Host "  Start  : powershell -NoProfile -ExecutionPolicy Bypass -File `"$LauncherPath`""
Write-Host "  Global : opencode.jsonc mcp.opendeepwiki-agent -> http://127.0.0.1:$Port/api/mcp (auto-start plugin: opendeepwiki-agent-autostart.js)"
Write-Host '  Apply  : .\scripts\deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config'
Write-Host '  Verify : .\scripts\deploy-all.ps1 -Only opendeepwiki-agent,mirror-plugins,global-config -Verify'
exit 0
