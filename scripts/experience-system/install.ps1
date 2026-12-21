# Minimal experience system installer.
#
# Copies the exp-system-agent profile and the experience plugin to
# ~/.config/opencode, creates the one global database directory, starts the
# service, and prints the /health JSON.
#
# This script does not modify any other agent. Verifier-Sisyphus,
# OpenCode-Builder, Verifier-Worker, Verifier-Team-Member, and every other
# profile stay untouched.

[CmdletBinding()]
param(
    [string]$ConfigDir = "",
    [string]$HostName = "127.0.0.1",
    [int]$Port = 18791,
    [string]$PythonExe = "python",
    [int]$TimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"

function Fail([string]$Message) {
    Write-Error $Message
    exit 1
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

$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$ServicePath = Join-Path $PSScriptRoot "service.py"
if (-not (Test-Path -LiteralPath $ServicePath)) {
    Fail "service.py not found: $ServicePath"
}

if ([string]::IsNullOrWhiteSpace($ConfigDir)) {
    $homeDir = $HOME
    if ([string]::IsNullOrWhiteSpace($homeDir)) { $homeDir = $env:USERPROFILE }
    if ([string]::IsNullOrWhiteSpace($homeDir)) { Fail "cannot resolve home directory" }
    $ConfigDir = Join-Path $homeDir ".config\opencode"
}

# --- 1. Copy the agent profile ---------------------------------------------
$AgentSource = Join-Path $RepoRoot ".opencode\agents\exp-system-agent.md"
if (-not (Test-Path -LiteralPath $AgentSource)) {
    Fail "agent profile not found: $AgentSource"
}
$AgentDir = Join-Path $ConfigDir "agents"
New-Item -ItemType Directory -Path $AgentDir -Force | Out-Null
Copy-Item -LiteralPath $AgentSource -Destination (Join-Path $AgentDir "exp-system-agent.md") -Force
Write-Output "copied agent: exp-system-agent.md"

# --- 2. Copy the experience plugin -----------------------------------------
# The plugin is produced by the profile/plugin work item. Accept the known
# names, then any single non-probe exp*.js file, then a packaged copy under
# scripts/experience-system/plugin.
$PluginCandidates = @(
    (Join-Path $RepoRoot ".opencode\plugins\experience-system.js"),
    (Join-Path $RepoRoot ".opencode\plugins\exp-system.js"),
    (Join-Path $RepoRoot ".opencode\plugins\exp_agent.js"),
    (Join-Path $PSScriptRoot "plugin\experience-system.js")
)

$PluginSource = $null
foreach ($candidate in $PluginCandidates) {
    if (Test-Path -LiteralPath $candidate) { $PluginSource = $candidate; break }
}

if (-not $PluginSource) {
    $pluginDir = Join-Path $RepoRoot ".opencode\plugins"
    if (Test-Path -LiteralPath $pluginDir) {
        $found = @(Get-ChildItem -LiteralPath $pluginDir -Filter "exp*.js" -File |
            Where-Object { $_.Name -ne "exp-toolgate.js" })
        if ($found.Count -eq 1) { $PluginSource = $found[0].FullName }
    }
}

if (-not $PluginSource) {
    Fail "experience plugin not found. Expected one of: $($PluginCandidates -join ', ')"
}

$PluginTargetDir = Join-Path $ConfigDir "plugins"
New-Item -ItemType Directory -Path $PluginTargetDir -Force | Out-Null
Copy-Item -LiteralPath $PluginSource -Destination (Join-Path $PluginTargetDir (Split-Path -Leaf $PluginSource)) -Force
Write-Output "copied plugin: $(Split-Path -Leaf $PluginSource)"

# Copy the plugin module directory when the entry point imports one.
$PluginModuleName = [System.IO.Path]::GetFileNameWithoutExtension($PluginSource)
$PluginModuleDir = Join-Path (Split-Path -Parent $PluginSource) $PluginModuleName
if (Test-Path -LiteralPath $PluginModuleDir -PathType Container) {
    $moduleTarget = Join-Path $PluginTargetDir $PluginModuleName
    if (Test-Path -LiteralPath $moduleTarget) { Remove-Item -LiteralPath $moduleTarget -Recurse -Force }
    Copy-Item -LiteralPath $PluginModuleDir -Destination $moduleTarget -Recurse -Force
    Write-Output "copied plugin modules: $PluginModuleName"
}

# --- 2b. Copy the service bundle -----------------------------------------
# exp_recover (plugin tool) starts service.py from the OpenCode config
# directory, so this works from every project, not only this repo checkout.
$ServiceBundleDir = Join-Path $ConfigDir "experience-service"
New-Item -ItemType Directory -Path $ServiceBundleDir -Force | Out-Null
$ServiceFiles = @("service.py", "mmr.py", "rerank.py", "selection.py")
foreach ($name in $ServiceFiles) {
    $src = Join-Path $PSScriptRoot $name
    if (Test-Path -LiteralPath $src) {
        Copy-Item -LiteralPath $src -Destination (Join-Path $ServiceBundleDir $name) -Force
    }
}
Write-Output "copied service bundle: $ServiceBundleDir"

# --- 3. Create the global database directory -------------------------------
if ($env:LOCALAPPDATA) {
    $DbDir = Join-Path $env:LOCALAPPDATA "opencode\experience"
} else {
    $DbDir = Join-Path $HOME ".local\share\opencode\experience"
}
New-Item -ItemType Directory -Path $DbDir -Force | Out-Null
$DbPath = Join-Path $DbDir "experience.db"
Write-Output "global db: $DbPath"

# --- 4. Start the service and print health ---------------------------------
function Get-Health {
    param([string]$BaseUrl)
    try {
        $response = Invoke-WebRequest -Uri "$BaseUrl/health" -UseBasicParsing -TimeoutSec 3
        if ($response.StatusCode -eq 200) {
            return ($response.Content | ConvertFrom-Json)
        }
    } catch {
        return $null
    }
    return $null
}

$BaseUrl = "http://$HostName`:$Port"

$existing = Get-Health -BaseUrl $BaseUrl
if ($existing) {
    Write-Output "service already healthy"
    Write-Output ($existing | ConvertTo-Json -Compress)
    exit 0
}

$OutLog = Join-Path $DbDir "service.out.log"
$ErrLog = Join-Path $DbDir "service.err.log"
$PidFile = Join-Path $DbDir "service.pid"

$HelperPath = Join-Path $PSScriptRoot "start-detached.ps1"
if (-not (Test-Path -LiteralPath $HelperPath)) {
    Fail "start-detached helper not found: $HelperPath"
}
$psExe = Join-Path $PSHOME "powershell.exe"
if (-not (Test-Path -LiteralPath $psExe)) { $psExe = "powershell.exe" }
if (Test-Path -LiteralPath $PidFile) { Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue }
$helperCommand = '"{0}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{1}" -PythonExe "{2}" -ServicePath "{3}" -HostName "{4}" -Port {5} -DbPath "{6}" -OutLog "{7}" -ErrLog "{8}" -PidFile "{9}"' -f $psExe, $HelperPath, $PythonExe, $ServicePath, $HostName, $Port, $DbPath, $OutLog, $ErrLog, $PidFile
$helperPid = Start-DetachedProcess -CommandLine $helperCommand -WorkingDirectory $PSScriptRoot
Write-Output "started detached helper pid=$helperPid"

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$health = $null
$servicePid = $null
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Seconds 1
    if (-not $servicePid -and (Test-Path -LiteralPath $PidFile)) {
        $rawPid = (Get-Content -LiteralPath $PidFile -Raw -ErrorAction SilentlyContinue)
        if ($rawPid -and ($rawPid.Trim() -match '^\d+$')) { $servicePid = [int]$rawPid.Trim() }
    }
    if ($servicePid -and -not (Get-Process -Id $servicePid -ErrorAction SilentlyContinue)) {
        $tail = ""
        if (Test-Path -LiteralPath $ErrLog) {
            $tail = (Get-Content -LiteralPath $ErrLog -Tail 20) -join " | "
        }
        Fail "service exited before health check (pid=$servicePid): $tail"
    }
    $health = Get-Health -BaseUrl $BaseUrl
    if ($health) { break }
}

if (-not $health) {
    Fail "health check timed out after $TimeoutSeconds s. See $ErrLog"
}

# Readiness gate: the service warms the embedding model (and the optional
# cross-encoder) before /health answers, so `ready` must be true. If an older
# service answered first, ask for an explicit warmup and check again.
if ($health.ready -ne $true) {
    try {
        Invoke-WebRequest -Uri "$BaseUrl/warmup" -UseBasicParsing -TimeoutSec $TimeoutSeconds | Out-Null
    } catch {
        # fall through to the readiness check below
    }
    $health = Get-Health -BaseUrl $BaseUrl
}
if (-not $health -or $health.ready -ne $true) {
    Fail "service is not ready (model warmup did not complete). See $ErrLog"
}

Write-Output ($health | ConvertTo-Json -Compress)
exit 0
