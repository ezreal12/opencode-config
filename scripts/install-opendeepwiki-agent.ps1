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
    Do not run dotnet publish. The existing publish\OpenDeepWiki.dll must exist
    and its ProductVersion commit must match the checked-out HEAD. For a patched
    install, the marker patch hash and publish hash must also match; otherwise
    the installer fails without advancing the marker.

.PARAMETER ForceBuild
    Always run dotnet publish, even when the recorded commit, patch hash and
    publish hash already match the checked-out source.

.PARAMETER NoStart
    Do not start or restart the service after installation. The marker records
    started=false when no managed service is running and noStart=true.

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
$SavedPatchPath = Join-Path $DataDir 'applied-patch.patch'
$AgentPidFile = Join-Path $DataDir 'server.pid'

$script:swapCompleted = $false
$script:backupPublishDir = ''
$script:serviceWasRunning = $false
$script:launcherBackupPath = ''
$script:previousMarkerPort = 0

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

function Get-FileSha256 {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return ''
    }
    return ((Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant())
}

function Set-FileAtomic {
    param([string]$SourcePath, [string]$DestinationPath)
    if (Test-Path -LiteralPath $DestinationPath) {
        $replaceBackup = $DestinationPath + '.replace-backup.' + [guid]::NewGuid().ToString('N')
        try {
            [System.IO.File]::Replace($SourcePath, $DestinationPath, $replaceBackup)
        } finally {
            if (Test-Path -LiteralPath $replaceBackup) {
                Remove-Item -LiteralPath $replaceBackup -Force -ErrorAction SilentlyContinue
            }
        }
    } else {
        [System.IO.File]::Move($SourcePath, $DestinationPath)
    }
}

function Get-Sha256Text {
    param([string]$Text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Text)
        $hash = $sha.ComputeHash($bytes)
        return (([System.BitConverter]::ToString($hash)) -replace '-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Get-PublishRuntimeInfo {
    param([string]$DllPath)
    $sha = ''
    $version = ''
    $commit = ''
    if (Test-Path -LiteralPath $DllPath -PathType Leaf) {
        try {
            $sha = Get-FileSha256 -Path $DllPath
        } catch {
            $sha = ''
        }
        try {
            $versionInfo = (Get-Item -LiteralPath $DllPath -ErrorAction Stop).VersionInfo
            $version = [string]$versionInfo.ProductVersion
            if ([string]::IsNullOrWhiteSpace($version)) {
                $version = [string]$versionInfo.FileVersion
            }
            if ($version -match '\+([0-9a-fA-F]{40})') {
                $commit = $Matches[1].ToLowerInvariant()
            }
        } catch {
        }
    }
    return [pscustomobject]@{ Sha256 = $sha; Version = $version; Commit = $commit }
}

function Invoke-HttpProbe {
    param([string]$Url)
    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        return [pscustomobject]@{ Ok = $true; StatusCode = [int]$response.StatusCode; Body = [string]$response.Content; Error = '' }
    } catch {
        $status = 0
        $body = ''
        try {
            if ($_.Exception.Response) {
                $status = [int]$_.Exception.Response.StatusCode
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
            }
        } catch {
        }
        return [pscustomobject]@{ Ok = $false; StatusCode = $status; Body = $body; Error = $_.Exception.Message }
    }
}

function Test-HealthHealthy {
    param([string]$TargetBaseUrl = '')
    if ([string]::IsNullOrWhiteSpace($TargetBaseUrl)) {
        $TargetBaseUrl = $BaseUrl
    }
    $probe = Invoke-HttpProbe -Url ($TargetBaseUrl + '/health')
    if (-not $probe.Ok -or $probe.StatusCode -ne 200) {
        return $false
    }
    try {
        $healthJson = $probe.Body | ConvertFrom-Json -ErrorAction Stop
        return ($null -ne $healthJson.status -and ([string]$healthJson.status -eq 'healthy'))
    } catch {
        return $false
    }
}

function Get-ServiceReadiness {
    param([string]$ExpectedCommit = '', [string]$TargetBaseUrl = '')
    if ([string]::IsNullOrWhiteSpace($TargetBaseUrl)) {
        $TargetBaseUrl = $BaseUrl
    }
    $healthProbe = Invoke-HttpProbe -Url ($TargetBaseUrl + '/health')
    if (-not $healthProbe.Ok -or $healthProbe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "health HTTP check failed (status=$($healthProbe.StatusCode), error=$($healthProbe.Error))"; ProductName = ''; Version = '' }
    }
    $healthStatus = ''
    try {
        $healthJson = $healthProbe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($null -ne $healthJson.status) {
            $healthStatus = [string]$healthJson.status
        }
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "health body is not valid JSON: $($_.Exception.Message)"; ProductName = ''; Version = '' }
    }
    if ($healthStatus -ne 'healthy') {
        return [pscustomobject]@{ Ok = $false; Reason = "health body status=$healthStatus (expected healthy)"; ProductName = ''; Version = '' }
    }
    $readyProbe = Invoke-HttpProbe -Url ($TargetBaseUrl + '/ready')
    if (-not $readyProbe.Ok -or $readyProbe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "ready HTTP check failed (status=$($readyProbe.StatusCode), error=$($readyProbe.Error))"; ProductName = ''; Version = '' }
    }
    $readyStatus = ''
    try {
        $readyJson = $readyProbe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($null -ne $readyJson.status) {
            $readyStatus = [string]$readyJson.status
        }
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "ready body is not valid JSON: $($_.Exception.Message)"; ProductName = ''; Version = '' }
    }
    if ($readyStatus -ne 'ready') {
        return [pscustomobject]@{ Ok = $false; Reason = "ready body status=$readyStatus (expected ready)"; ProductName = ''; Version = '' }
    }
    $versionProbe = Invoke-HttpProbe -Url ($TargetBaseUrl + '/api/system/version')
    if (-not $versionProbe.Ok -or $versionProbe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "version HTTP check failed (status=$($versionProbe.StatusCode), error=$($versionProbe.Error))"; ProductName = ''; Version = '' }
    }
    $productName = ''
    $version = ''
    try {
        $versionJson = $versionProbe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($versionJson.success -ne $true -or $null -eq $versionJson.data) {
            return [pscustomobject]@{ Ok = $false; Reason = 'version response is missing success/data'; ProductName = ''; Version = '' }
        }
        $productName = [string]$versionJson.data.productName
        $version = [string]$versionJson.data.version
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "version body is not valid JSON: $($_.Exception.Message)"; ProductName = ''; Version = '' }
    }
    if ($productName -ne 'OpenDeepWiki') {
        return [pscustomobject]@{ Ok = $false; Reason = "version productName=$productName (expected OpenDeepWiki)"; ProductName = $productName; Version = $version }
    }
    if (-not [string]::IsNullOrWhiteSpace($ExpectedCommit)) {
        if ([string]::IsNullOrWhiteSpace($version) -or (-not $version.ToLowerInvariant().Contains($ExpectedCommit.ToLowerInvariant()))) {
            return [pscustomobject]@{ Ok = $false; Reason = "version '$version' does not contain expected commit $ExpectedCommit"; ProductName = $productName; Version = $version }
        }
    }
    return [pscustomobject]@{ Ok = $true; Reason = ''; ProductName = $productName; Version = $version }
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
            return [pscustomobject]@{ Ok = $false; ProcessId = 0; Error = "Win32_Process.Create failed (return $($created.ReturnValue))" }
        }
        return [pscustomobject]@{ Ok = $true; ProcessId = [int]$created.ProcessId; Error = '' }
    } catch {
        return [pscustomobject]@{ Ok = $false; ProcessId = 0; Error = $_.Exception.Message }
    }
}

function Get-DotnetProcessIdentity {
    param([int]$ProcessId)
    try {
        $wp = Get-CimInstance Win32_Process -Filter "ProcessId = $ProcessId" -ErrorAction Stop
        if ($null -eq $wp) {
            return $null
        }
        return [pscustomobject]@{ ProcessId = [int]$wp.ProcessId; Name = [string]$wp.Name; CommandLine = [string]$wp.CommandLine }
    } catch {
        return [pscustomobject]@{ ProcessId = $ProcessId; Name = ''; CommandLine = ''; Error = $_.Exception.Message }
    }
}

function Get-ManagedDotnetProcesses {
    $found = @{}
    $dllNeedles = @($PublishDll)
    try {
        $fullDll = [System.IO.Path]::GetFullPath($PublishDll)
        if ($fullDll -ne $PublishDll) {
            $dllNeedles += $fullDll
        }
    } catch {
    }

    if (Test-Path -LiteralPath $AgentPidFile -PathType Leaf) {
        try {
            $rawPid = (Get-Content -LiteralPath $AgentPidFile -Raw -Encoding ASCII -ErrorAction Stop).Trim()
            if ($rawPid -match '^\d+$') {
                $candidate = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
                if ($candidate) {
                    $identity = Get-DotnetProcessIdentity -ProcessId $candidate.Id
                    $isManaged = $false
                    if ($identity -and ($identity.Name -ieq 'dotnet.exe') -and $identity.CommandLine) {
                        foreach ($needle in $dllNeedles) {
                            if ($identity.CommandLine.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                                $isManaged = $true
                                break
                            }
                        }
                    }
                    if ($isManaged) {
                        $found[$candidate.Id] = $candidate
                    } else {
                        Write-Warn "ignoring $AgentPidFile pid=${rawPid}: process is not the managed OpenDeepWiki dotnet process for $PublishDll"
                    }
                }
            } else {
                Write-Warn "invalid pid in ${AgentPidFile}: '$rawPid'"
            }
        } catch {
            Write-Warn "cannot read ${AgentPidFile}: $($_.Exception.Message)"
        }
    }

    $enumError = ''
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" -ErrorAction Stop)
        foreach ($wp in $procs) {
            $cmd = [string]$wp.CommandLine
            if ([string]::IsNullOrWhiteSpace($cmd)) {
                continue
            }
            $matchesDll = $false
            foreach ($needle in $dllNeedles) {
                if ($cmd.IndexOf($needle, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $matchesDll = $true
                    break
                }
            }
            if (-not $matchesDll) {
                continue
            }
            $p = Get-Process -Id ([int]$wp.ProcessId) -ErrorAction SilentlyContinue
            if ($p) {
                $found[$p.Id] = $p
            }
        }
    } catch {
        $enumError = $_.Exception.Message
    }

    return [pscustomobject]@{ Processes = @($found.Values); Error = $enumError }
}

function Stop-ManagedAgentService {
    param([int[]]$HealthPorts = @())
    $enum = Get-ManagedDotnetProcesses
    if ($enum.Error) {
        return [pscustomobject]@{ Ok = $false; Error = "cannot enumerate dotnet processes: $($enum.Error)"; Stopped = @() }
    }
    $targets = @($enum.Processes)
    $portList = @()
    foreach ($hp in @($HealthPorts)) {
        if (($hp -ge 1) -and ($hp -le 65535) -and ($portList -notcontains $hp)) {
            $portList += $hp
        }
    }
    if ($targets.Count -eq 0) {
        foreach ($hp in $portList) {
            if (Test-HealthHealthy -TargetBaseUrl ("http://127.0.0.1:$hp")) {
                return [pscustomobject]@{ Ok = $false; Error = "service is healthy at http://127.0.0.1:$hp but no matching managed dotnet process was found for $PublishDll"; Stopped = @() }
            }
        }
        return [pscustomobject]@{ Ok = $true; Error = ''; Stopped = @() }
    }

    $stopped = @()
    foreach ($p in $targets) {
        try {
            Stop-Process -Id $p.Id -ErrorAction Stop
            $stopped += $p.Id
        } catch {
            return [pscustomobject]@{ Ok = $false; Error = "cannot stop pid=$($p.Id): $($_.Exception.Message)"; Stopped = $stopped }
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
            } catch {
                return [pscustomobject]@{ Ok = $false; Error = "cannot force-stop pid=$($q.Id): $($_.Exception.Message)"; Stopped = $stopped }
            }
        }
    }

    foreach ($p in $targets) {
        $deadline = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $deadline) {
            if (-not (Get-Process -Id $p.Id -ErrorAction SilentlyContinue)) { break }
            Start-Sleep -Milliseconds 200
        }
        if (Get-Process -Id $p.Id -ErrorAction SilentlyContinue) {
            return [pscustomobject]@{ Ok = $false; Error = "managed process pid=$($p.Id) is still alive after stop"; Stopped = $stopped }
        }
    }

    foreach ($hp in $portList) {
        $targetBase = "http://127.0.0.1:$hp"
        $deadline = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $deadline) {
            if (-not (Test-HealthHealthy -TargetBaseUrl $targetBase)) { break }
            Start-Sleep -Milliseconds 300
        }
        if (Test-HealthHealthy -TargetBaseUrl $targetBase) {
            return [pscustomobject]@{ Ok = $false; Error = "service at $targetBase is still healthy after stopping the managed old process"; Stopped = $stopped }
        }
    }

    if (Test-Path -LiteralPath $AgentPidFile) {
        try {
            Remove-Item -LiteralPath $AgentPidFile -Force -ErrorAction Stop
        } catch {
            Write-Warn "cannot remove stale ${AgentPidFile}: $($_.Exception.Message)"
        }
    }
    return [pscustomobject]@{ Ok = $true; Error = ''; Stopped = $stopped }
}

function Start-LauncherDetached {
    param(
        [string]$LauncherFile,
        [int]$LaunchPort,
        [string]$ExpectedCommit = '',
        [int]$PreviousPort = 0,
        [int]$TimeoutSeconds = 150
    )
    $psExe = Join-Path $PSHOME 'powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) { $psExe = 'powershell.exe' }
    $launcherArgs = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $LauncherFile, '-Restart', '-Port', [string]$LaunchPort)
    if (-not [string]::IsNullOrWhiteSpace($ExpectedCommit)) {
        $launcherArgs += @('-ExpectedCommit', $ExpectedCommit)
    }
    if (($PreviousPort -gt 0) -and ($PreviousPort -ne $LaunchPort)) {
        $launcherArgs += @('-PreviousPort', [string]$PreviousPort)
    }
    $quotedArgs = @()
    foreach ($a in $launcherArgs) {
        if ($a -match '[\s"]') {
            $quotedArgs += ('"' + ($a -replace '"', '\"') + '"')
        } else {
            $quotedArgs += $a
        }
    }
    $launcherCommand = '"{0}" {1}' -f $psExe, ($quotedArgs -join ' ')
    $startResult = Start-DetachedProcess -CommandLine $launcherCommand -WorkingDirectory $InstallDir
    if (-not $startResult.Ok) {
        return [pscustomobject]@{ Ok = $false; Error = $startResult.Error; LauncherPid = 0 }
    }
    $launcherPid = $startResult.ProcessId
    Write-Step "launcher pid=$launcherPid (detached via WMI)"
    $launcherDeadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $launcherDeadline) {
        if (-not (Get-Process -Id $launcherPid -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 500
    }
    if (Get-Process -Id $launcherPid -ErrorAction SilentlyContinue) {
        try { Stop-Process -Id $launcherPid -Force -ErrorAction SilentlyContinue } catch { }
        return [pscustomobject]@{ Ok = $false; Error = "launcher did not finish within ${TimeoutSeconds}s (pid=$launcherPid)."; LauncherPid = $launcherPid }
    }
    return [pscustomobject]@{ Ok = $true; Error = ''; LauncherPid = $launcherPid }
}

function Restore-PublishOnFailure {
    param([string]$Reason)
    if ((-not $script:swapCompleted) -and [string]::IsNullOrWhiteSpace($script:launcherBackupPath) -and (-not $script:serviceWasRunning)) {
        return
    }
    Write-Warn "rolling back publish/launcher after failure: $Reason"

    $rollbackPorts = @()
    if (($script:previousMarkerPort -ge 1) -and ($script:previousMarkerPort -le 65535)) {
        $rollbackPorts += $script:previousMarkerPort
    }
    if (($Port -ge 1) -and ($Port -le 65535) -and ($rollbackPorts -notcontains $Port)) {
        $rollbackPorts += $Port
    }
    if (-not $NoStart) {
        try {
            $stopResult = Stop-ManagedAgentService -HealthPorts $rollbackPorts
            if (-not $stopResult.Ok) {
                Write-Warn "rollback stop warning: $($stopResult.Error)"
            }
        } catch {
            Write-Warn "rollback stop failed: $($_.Exception.Message)"
        }
    } else {
        Write-Warn '-NoStart: skipping service stop during rollback'
    }

    if (-not [string]::IsNullOrWhiteSpace($script:launcherBackupPath)) {
        try {
            if (Test-Path -LiteralPath $script:launcherBackupPath) {
                Copy-Item -LiteralPath $script:launcherBackupPath -Destination $LauncherPath -Force -ErrorAction Stop
                Write-Warn 'previous launcher restored'
            }
        } catch {
            Write-Warn "cannot restore previous launcher: $($_.Exception.Message)"
        }
    }

    if ($script:swapCompleted -and (-not [string]::IsNullOrWhiteSpace($script:backupPublishDir))) {
        try {
            if (Test-Path -LiteralPath $PublishDir) {
                $failedDir = $PublishDir + '.failed.' + [guid]::NewGuid().ToString('N')
                Move-Item -LiteralPath $PublishDir -Destination $failedDir -ErrorAction Stop
                Remove-Item -LiteralPath $failedDir -Recurse -Force -ErrorAction SilentlyContinue
            }
            if (Test-Path -LiteralPath $script:backupPublishDir) {
                Move-Item -LiteralPath $script:backupPublishDir -Destination $PublishDir -ErrorAction Stop
                $script:swapCompleted = $false
                $script:backupPublishDir = ''
                Write-Warn 'previous publish output restored'
            }
        } catch {
            Write-Warn "cannot restore previous publish output: $($_.Exception.Message)"
        }
    }

    if ((-not $NoStart) -and $script:serviceWasRunning -and (Test-Path -LiteralPath $LauncherPath)) {
        $rollbackPort = if ($script:previousMarkerPort -gt 0) { $script:previousMarkerPort } else { $Port }
        try {
            $restartResult = Start-LauncherDetached -LauncherFile $LauncherPath -LaunchPort $rollbackPort -ExpectedCommit '' -PreviousPort 0 -TimeoutSeconds 150
            if ($restartResult.Ok) {
                Write-Warn "previous service restart attempted on port $rollbackPort"
            } else {
                Write-Warn "previous service restart warning: $($restartResult.Error)"
            }
        } catch {
            Write-Warn "previous service restart failed: $($_.Exception.Message)"
        }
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
    Write-Step "DRY RUN - would build src\OpenDeepWiki\OpenDeepWiki.csproj -c Release into staging and atomically swap $PublishDir"
    Write-Step "DRY RUN - would write $LauncherPath (default port $Port)"
    if ($NoStart) {
        Write-Step 'DRY RUN - would not start the service (-NoStart)'
    } else {
        Write-Step "DRY RUN - would restart the service if needed and verify $BaseUrl/health, /ready, /api/system/version"
    }
    exit 0
}

# --- 0. Inspect the previous marker (no silent fallback on corrupt state) ----
$previous = $null
$previousHead = ''
$previousPatchSha = ''
$previousPublishSha = ''
$previousBuiltCommit = ''
$previousBuiltAt = ''
$previousStartedAt = ''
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
    $previousProps = @($previous.PSObject.Properties.Name)
    if ($previousProps -contains 'patchSha256') { $previousPatchSha = [string]$previous.patchSha256 }
    if ($previousProps -contains 'publishSha256') { $previousPublishSha = [string]$previous.publishSha256 }
    if ($previousProps -contains 'builtCommit') {
        $previousBuiltCommit = [string]$previous.builtCommit
    } else {
        $previousBuiltCommit = $previousHead
    }
    if ($previousProps -contains 'builtAt') { $previousBuiltAt = [string]$previous.builtAt }
    if ($previousProps -contains 'startedAt') { $previousStartedAt = [string]$previous.startedAt }
    $markerPort = $null
    if ($previousProps -contains 'port') {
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
    } else {
        $script:previousMarkerPort = [int]$markerPort
        if ($markerPort -ne $Port) {
            Write-Step "migrating install marker port $markerPort -> $Port"
        }
    }
}

# --- 0b. Refuse unsafe -NoStart port migration before any mutation -------
if ($NoStart -and ($script:previousMarkerPort -gt 0) -and ($script:previousMarkerPort -ne $Port)) {
    $oldPortBase = "http://127.0.0.1:$($script:previousMarkerPort)"
    if (Test-HealthHealthy -TargetBaseUrl $oldPortBase) {
        Fail "port migration from $($script:previousMarkerPort) to $Port requires stopping the running service at $oldPortBase; rerun without -NoStart"
    }
    $migrationEnum = Get-ManagedDotnetProcesses
    if ($migrationEnum.Error) {
        Fail "port migration from $($script:previousMarkerPort) to $Port cannot enumerate dotnet processes: $($migrationEnum.Error)"
    }
    if (@($migrationEnum.Processes).Count -gt 0) {
        $migrationPids = @($migrationEnum.Processes | ForEach-Object { $_.Id }) -join ','
        Fail "port migration from $($script:previousMarkerPort) to $Port found running managed service pid(s): $migrationPids; rerun without -NoStart"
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
    $statusBeforeReverse = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('status', '--porcelain', '--untracked-files=no')
    if ($statusBeforeReverse.ExitCode -ne 0) {
        Fail "git status failed (exit $($statusBeforeReverse.ExitCode)): $($statusBeforeReverse.Text)"
    }
    if (-not [string]::IsNullOrWhiteSpace($statusBeforeReverse.StdOut)) {
        $reverseCandidates = @()
        if (Test-Path -LiteralPath $PatchPath -PathType Leaf) { $reverseCandidates += $PatchPath }
        if ((Test-Path -LiteralPath $SavedPatchPath -PathType Leaf) -and ($SavedPatchPath -ne $PatchPath)) { $reverseCandidates += $SavedPatchPath }
        if ($reverseCandidates.Count -eq 0) {
            Fail "working tree has uncommitted tracked changes and no patch is available to reverse: $InstallDir"
        }
        $reversed = $false
        $reverseNotes = @()
        foreach ($candidate in $reverseCandidates) {
            $reverseCheck = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', '--reverse', '--check', $candidate)
            if ($reverseCheck.ExitCode -eq 0) {
                Write-Step "reversing previously applied patch: $candidate"
                $reverseApply = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('apply', '--reverse', $candidate)
                if ($reverseApply.ExitCode -ne 0) {
                    Fail "patch mismatch: git apply --reverse failed for ${candidate} (exit $($reverseApply.ExitCode)): $($reverseApply.Text)"
                }
                $reversed = $true
                break
            } else {
                $reverseNotes += "$candidate (exit $($reverseCheck.ExitCode))"
            }
        }
        if (-not $reversed) {
            Fail "patch mismatch: working tree has tracked changes that do not match the current or saved patch ($($reverseNotes -join '; ')); clean the clone or restore the applied patch before retrying: $InstallDir"
        }
        $statusAfterReverse = Invoke-Git -WorkingDirectory $InstallDir -Arguments @('status', '--porcelain', '--untracked-files=no')
        if ($statusAfterReverse.ExitCode -ne 0) {
            Fail "git status failed after reversing patch (exit $($statusAfterReverse.ExitCode)): $($statusAfterReverse.Text)"
        }
        if (-not [string]::IsNullOrWhiteSpace($statusAfterReverse.StdOut)) {
            Fail "patch mismatch: working tree still has uncommitted tracked changes after reversing the applied patch: $InstallDir`n$($statusAfterReverse.StdOut)"
        }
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
    $savedTmp = ''
    try {
        New-Item -ItemType Directory -Path $DataDir -Force -ErrorAction Stop | Out-Null
        $savedTmp = $SavedPatchPath + '.tmp.' + [guid]::NewGuid().ToString('N')
        Copy-Item -LiteralPath $PatchPath -Destination $savedTmp -Force -ErrorAction Stop
        Set-FileAtomic -SourcePath $savedTmp -DestinationPath $SavedPatchPath
    } catch {
        $savePatchErr = $_.Exception.Message
        if ($savedTmp -and (Test-Path -LiteralPath $savedTmp)) {
            Remove-Item -LiteralPath $savedTmp -Force -ErrorAction SilentlyContinue
        }
        Fail "cannot save applied patch copy to ${SavedPatchPath}: $savePatchErr"
    }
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

# --- 2. Publish the host-native backend into staging, then swap -------------
try {
    New-Item -ItemType Directory -Path $PublishDir -Force -ErrorAction Stop | Out-Null
    New-Item -ItemType Directory -Path $DataDir -Force -ErrorAction Stop | Out-Null
} catch {
    Fail "cannot create install directories under $InstallDir : $($_.Exception.Message)"
}

$currentPatchSha256 = ''
if (Test-Path -LiteralPath $PatchPath -PathType Leaf) {
    $currentPatchSha256 = Get-FileSha256 -Path $PatchPath
}
$sourceDigest = Get-Sha256Text -Text ("commit=$headSha`npatch=$currentPatchSha256")
$publishInfoBefore = Get-PublishRuntimeInfo -DllPath $PublishDll
$publishExists = Test-Path -LiteralPath $PublishDll -PathType Leaf

if ($SkipBuild) {
    $skipIssues = @()
    if (-not $publishExists) {
        $skipIssues += "publish output is missing: $PublishDll"
    }
    if ($publishExists -and ($publishInfoBefore.Commit -ne $headSha.ToLowerInvariant())) {
        $skipIssues += "publish ProductVersion commit '$($publishInfoBefore.Commit)' does not match HEAD $headSha"
    }
    if ($currentPatchSha256 -and (-not $previousPatchSha)) {
        $skipIssues += 'install marker has no patchSha256 to prove the current patch is built'
    }
    if ($previousPatchSha -ne $currentPatchSha256) {
        $skipIssues += 'patch hash changed'
    }
    if ($previousHead -and ($previousHead -ne $headSha)) {
        $skipIssues += "commit changed ($previousHead -> $headSha)"
    }
    if ((-not $previous) -and $currentPatchSha256) {
        $skipIssues += 'no install marker exists for a patched -SkipBuild install'
    }
    if ($previousPublishSha -and $publishExists -and ($publishInfoBefore.Sha256 -ne $previousPublishSha)) {
        $skipIssues += 'publish hash does not match install marker (stale/corrupt)'
    }
    if (($previousPublishSha -eq '') -and $previous -and $currentPatchSha256) {
        $skipIssues += 'install marker has no publishSha256 to prove the publish output'
    }
    if ($skipIssues.Count -gt 0) {
        Fail ("-SkipBuild rejected: " + ($skipIssues -join '; '))
    }
    Write-Step 'validated existing publish output for -SkipBuild'
}

$buildReasons = @()
if ($ForceBuild) { $buildReasons += 'ForceBuild' }
if (-not $publishExists) { $buildReasons += 'publish output missing' }
if ($previousHead -ne $headSha) { $buildReasons += "commit changed ($previousHead -> $headSha)" }
if ($previousPatchSha -ne $currentPatchSha256) { $buildReasons += 'patch hash changed' }
if (-not $previousPublishSha) {
    $buildReasons += 'marker has no publishSha256'
} elseif ($publishExists -and ($publishInfoBefore.Sha256 -ne $previousPublishSha)) {
    $buildReasons += 'publish hash does not match marker (stale/corrupt)'
}
if ($previous -and $previousBuiltCommit -and ($previousBuiltCommit -ne $headSha)) {
    $buildReasons += "builtCommit mismatch ($previousBuiltCommit -> $headSha)"
}
$needsBuild = (-not $SkipBuild) -and ($buildReasons.Count -gt 0)
if ($needsBuild) {
    Write-Step ("build required: " + ($buildReasons -join ', '))
}

$stagingPublishDir = ''
if ($needsBuild) {
    $stagingPublishDir = Join-Path $InstallDir ('publish.staging.' + [guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $stagingPublishDir -Force -ErrorAction Stop | Out-Null
    } catch {
        Fail "cannot create staging publish directory ${stagingPublishDir}: $($_.Exception.Message)"
    }
    Write-Step "publishing backend (Release) -> $stagingPublishDir"
    $publishResult = Invoke-External -FilePath $dotnetExe -Arguments @('publish', $projectPath, '-c', 'Release', '-o', $stagingPublishDir, '--nologo') -WorkingDirectory $InstallDir
    if ($VerboseOutput -and $publishResult.Text) {
        Write-Step "dotnet publish output:`n$($publishResult.Text)"
    }
    if ($publishResult.ExitCode -ne 0) {
        if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
        Fail "dotnet publish failed (exit $($publishResult.ExitCode)): $($publishResult.Text)"
    }
    $stagedDll = Join-Path $stagingPublishDir 'OpenDeepWiki.dll'
    if (-not (Test-Path -LiteralPath $stagedDll -PathType Leaf)) {
        if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
        Fail "dotnet publish did not produce $stagedDll"
    }
    Write-Step 'publish staging completed'
} else {
    Write-Step "publish output is current for $headSha (patch=$currentPatchSha256)"
}

if ($needsBuild) {
    $swapPorts = @($Port)
    if (($script:previousMarkerPort -gt 0) -and ($script:previousMarkerPort -ne $Port)) {
        $swapPorts += $script:previousMarkerPort
    }
    $preEnum = Get-ManagedDotnetProcesses
    if ($preEnum.Error) {
        if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
        Fail "cannot enumerate dotnet processes before publish swap: $($preEnum.Error)"
    }
    $preHealthy = $false
    foreach ($hp in $swapPorts) {
        if (Test-HealthHealthy -TargetBaseUrl ("http://127.0.0.1:$hp")) { $preHealthy = $true }
    }
    if ((@($preEnum.Processes).Count -gt 0) -or $preHealthy) {
        if ($NoStart) {
            $runningPids = @($preEnum.Processes | ForEach-Object { $_.Id })
            $runningPidText = if ($runningPids.Count -gt 0) { $runningPids -join ',' } else { 'none' }
            if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
            Fail "-NoStart cannot replace the publish output while a managed service is running (pid(s): $runningPidText, ports: $($swapPorts -join ',')); rerun without -NoStart so the service can be stopped and restarted"
        }
        $script:serviceWasRunning = $true
        Write-Step 'stopping managed service before publish swap ...'
        $stopBeforeSwap = Stop-ManagedAgentService -HealthPorts $swapPorts
        if (-not $stopBeforeSwap.Ok) {
            if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
            Fail "cannot stop existing service before publish swap: $($stopBeforeSwap.Error)"
        }
        $stoppedText = if (@($stopBeforeSwap.Stopped).Count -gt 0) { @($stopBeforeSwap.Stopped) -join ',' } else { 'none' }
        Write-Step "stopped managed service pid(s): $stoppedText"
    }

    $script:backupPublishDir = Join-Path $InstallDir ('publish.backup.' + [guid]::NewGuid().ToString('N'))
    try {
        if (Test-Path -LiteralPath $PublishDir) {
            Move-Item -LiteralPath $PublishDir -Destination $script:backupPublishDir -ErrorAction Stop
        }
        Move-Item -LiteralPath $stagingPublishDir -Destination $PublishDir -ErrorAction Stop
        $script:swapCompleted = $true
    } catch {
        $swapMessage = $_.Exception.Message
        if ((Test-Path -LiteralPath $script:backupPublishDir) -and (-not (Test-Path -LiteralPath $PublishDir))) {
            try {
                Move-Item -LiteralPath $script:backupPublishDir -Destination $PublishDir -ErrorAction Stop
            } catch {
                Write-Warn "cannot restore previous publish directory: $($_.Exception.Message)"
            }
        }
        if (Test-Path -LiteralPath $stagingPublishDir) { Remove-Item -LiteralPath $stagingPublishDir -Recurse -Force -ErrorAction SilentlyContinue }
        if ($script:serviceWasRunning) {
            Restore-PublishOnFailure "publish swap failed: $swapMessage"
        }
        Fail "cannot swap staging publish into ${PublishDir}: $swapMessage"
    }
    Write-Step "publish output swapped into $PublishDir"
}

# --- 3. Write the keyless launcher -----------------------------------------
$launcher = @'
param(
    [int]$Port = __PORT__,
    [int]$TimeoutSeconds = 120,
    [switch]$Foreground,
    [switch]$Restart,
    [string]$ExpectedCommit = '',
    [int]$PreviousPort = 0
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

function Invoke-AgentHttp {
    param([string]$Url)
    try {
        $response = Invoke-WebRequest -Uri $Url -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
        return [pscustomobject]@{ Ok = $true; StatusCode = [int]$response.StatusCode; Body = [string]$response.Content; Error = '' }
    } catch {
        $status = 0
        $body = ''
        try {
            if ($_.Exception.Response) {
                $status = [int]$_.Exception.Response.StatusCode
                $stream = $_.Exception.Response.GetResponseStream()
                if ($stream) {
                    $reader = New-Object System.IO.StreamReader($stream)
                    try { $body = $reader.ReadToEnd() } finally { $reader.Dispose() }
                }
            }
        } catch {
        }
        return [pscustomobject]@{ Ok = $false; StatusCode = $status; Body = $body; Error = $_.Exception.Message }
    }
}

function Get-AgentHealth {
    param([string]$TargetBaseUrl = '')
    if ([string]::IsNullOrWhiteSpace($TargetBaseUrl)) { $TargetBaseUrl = $BaseUrl }
    $probe = Invoke-AgentHttp -Url ($TargetBaseUrl + '/health')
    if (-not $probe.Ok -or $probe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "health HTTP check failed (status=$($probe.StatusCode), error=$($probe.Error))" }
    }
    $status = ''
    try {
        $json = $probe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($null -ne $json.status) { $status = [string]$json.status }
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "health body is not valid JSON: $($_.Exception.Message)" }
    }
    if ($status -ne 'healthy') {
        return [pscustomobject]@{ Ok = $false; Reason = "health body status=$status (expected healthy)" }
    }
    return [pscustomobject]@{ Ok = $true; Reason = '' }
}

function Get-AgentReadiness {
    param([string]$Expected = '', [string]$TargetBaseUrl = '')
    if ([string]::IsNullOrWhiteSpace($TargetBaseUrl)) { $TargetBaseUrl = $BaseUrl }
    $health = Get-AgentHealth -TargetBaseUrl $TargetBaseUrl
    if (-not $health.Ok) { return [pscustomobject]@{ Ok = $false; Reason = $health.Reason; Version = '' } }
    $readyProbe = Invoke-AgentHttp -Url ($TargetBaseUrl + '/ready')
    if (-not $readyProbe.Ok -or $readyProbe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "ready HTTP check failed (status=$($readyProbe.StatusCode), error=$($readyProbe.Error))"; Version = '' }
    }
    $readyStatus = ''
    try {
        $readyJson = $readyProbe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($null -ne $readyJson.status) { $readyStatus = [string]$readyJson.status }
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "ready body is not valid JSON: $($_.Exception.Message)"; Version = '' }
    }
    if ($readyStatus -ne 'ready') {
        return [pscustomobject]@{ Ok = $false; Reason = "ready body status=$readyStatus (expected ready)"; Version = '' }
    }
    $versionProbe = Invoke-AgentHttp -Url ($TargetBaseUrl + '/api/system/version')
    if (-not $versionProbe.Ok -or $versionProbe.StatusCode -ne 200) {
        return [pscustomobject]@{ Ok = $false; Reason = "version HTTP check failed (status=$($versionProbe.StatusCode), error=$($versionProbe.Error))"; Version = '' }
    }
    $productName = ''
    $version = ''
    try {
        $versionJson = $versionProbe.Body | ConvertFrom-Json -ErrorAction Stop
        if ($versionJson.success -ne $true -or $null -eq $versionJson.data) {
            return [pscustomobject]@{ Ok = $false; Reason = 'version response is missing success/data'; Version = '' }
        }
        $productName = [string]$versionJson.data.productName
        $version = [string]$versionJson.data.version
    } catch {
        return [pscustomobject]@{ Ok = $false; Reason = "version body is not valid JSON: $($_.Exception.Message)"; Version = '' }
    }
    if ($productName -ne 'OpenDeepWiki') {
        return [pscustomobject]@{ Ok = $false; Reason = "version productName=$productName (expected OpenDeepWiki)"; Version = $version }
    }
    if (-not [string]::IsNullOrWhiteSpace($Expected)) {
        if ([string]::IsNullOrWhiteSpace($version) -or (-not $version.ToLowerInvariant().Contains($Expected.ToLowerInvariant()))) {
            return [pscustomobject]@{ Ok = $false; Reason = "version '$version' does not contain expected commit $Expected"; Version = $version }
        }
    }
    return [pscustomobject]@{ Ok = $true; Reason = ''; Version = $version }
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
    $proc = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
    if (-not $proc) { return $null }
    $isManaged = $false
    try {
        $wp = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.Id)" -ErrorAction Stop
        if ($wp -and ([string]$wp.Name -ieq 'dotnet.exe') -and ([string]$wp.CommandLine).IndexOf($Dll, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $isManaged = $true
        }
    } catch {
        Write-Host "[opendeepwiki-agent] WARN: cannot verify recorded pid=$($proc.Id): $($_.Exception.Message)" -ForegroundColor Yellow
        return $null
    }
    if (-not $isManaged) {
        Write-Host "[opendeepwiki-agent] WARN: ignoring $PidFile pid=$($proc.Id): process is not the managed OpenDeepWiki dotnet process" -ForegroundColor Yellow
        return $null
    }
    return $proc
}

function Get-AgentProcesses {
    $found = @{}
    $recorded = Get-RecordedAgentProcess
    if ($recorded) { $found[$recorded.Id] = $recorded }
    $enumError = ''
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" -ErrorAction Stop)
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
    if ($result.EnumerationError) {
        Fail-Launcher "cannot enumerate dotnet processes while stopping the managed service: $($result.EnumerationError)"
    }
    $targets = @($result.Processes)
    $portsToCheck = @($Port)
    if (($PreviousPort -gt 0) -and ($PreviousPort -ne $Port)) { $portsToCheck += $PreviousPort }
    if ($targets.Count -eq 0) {
        foreach ($hp in $portsToCheck) {
            if ((Get-AgentHealth -TargetBaseUrl ("http://127.0.0.1:$hp")).Ok) {
                Fail-Launcher "service is healthy at http://127.0.0.1:$hp but no matching local dotnet process was found for $Dll"
            }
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
    foreach ($hp in $portsToCheck) {
        $targetBase = "http://127.0.0.1:$hp"
        $deadline = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $deadline) {
            if (-not (Get-AgentHealth -TargetBaseUrl $targetBase).Ok) { break }
            Start-Sleep -Milliseconds 300
        }
        if ((Get-AgentHealth -TargetBaseUrl $targetBase).Ok) {
            Fail-Launcher "service at $targetBase is still healthy after stopping the old process"
        }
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

if ([string]::IsNullOrWhiteSpace($ExpectedCommit)) {
    $markerPath = Join-Path $DataDir 'install.json'
    if (Test-Path -LiteralPath $markerPath -PathType Leaf) {
        try {
            $markerJson = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            if ($markerJson -and (-not [string]::IsNullOrWhiteSpace([string]$markerJson.commit))) {
                $ExpectedCommit = [string]$markerJson.commit
            }
        } catch {
            Write-Host "[opendeepwiki-agent] WARN: cannot read expected commit from ${markerPath}: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}

if ((-not $Restart) -and (-not $Foreground)) {
    $existingHealth = Get-AgentHealth -TargetBaseUrl $BaseUrl
    if ($existingHealth.Ok) {
        $recorded = Get-RecordedAgentProcess
        if ($recorded) {
            $existingReady = Get-AgentReadiness -Expected $ExpectedCommit -TargetBaseUrl $BaseUrl
            if ($existingReady.Ok) {
                Write-Host "[opendeepwiki-agent] already running pid=$($recorded.Id) at $BaseUrl ($($existingReady.Version))"
                exit 0
            }
            Fail-Launcher "service at $BaseUrl is healthy but not ready/version-matched: $($existingReady.Reason)"
        }
        Fail-Launcher "service is healthy at $BaseUrl but $PidFile does not record a live managed process; use -Restart or free the port"
    }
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
$lastReadinessReason = ''
while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if ($proc.HasExited) {
        Write-Host "[opendeepwiki-agent] FAIL: dotnet exited early with code $($proc.ExitCode)" -ForegroundColor Red
        if (Test-Path -LiteralPath $errLog) {
            Get-Content -LiteralPath $errLog -Tail 20 | ForEach-Object { Write-Host $_ }
        }
        exit 1
    }
    $readiness = Get-AgentReadiness -Expected $ExpectedCommit -TargetBaseUrl $BaseUrl
    if ($readiness.Ok) {
        Write-Host "[opendeepwiki-agent] started pid=$($proc.Id) url=$BaseUrl version=$($readiness.Version)"
        exit 0
    }
    $lastReadinessReason = $readiness.Reason
}
if (-not $proc.HasExited) {
    try { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue } catch { }
}
Write-Host "[opendeepwiki-agent] FAIL: readiness timed out after $TimeoutSeconds s: $lastReadinessReason. See $errLog" -ForegroundColor Red
if (Test-Path -LiteralPath $errLog) {
    Get-Content -LiteralPath $errLog -Tail 20 | ForEach-Object { Write-Host $_ }
}
exit 1
'@

$launcher = $launcher.Replace('__PORT__', [string]$Port)
$script:launcherBackupPath = ''
if (Test-Path -LiteralPath $LauncherPath -PathType Leaf) {
    $script:launcherBackupPath = $LauncherPath + '.bak.' + [guid]::NewGuid().ToString('N')
    try {
        Copy-Item -LiteralPath $LauncherPath -Destination $script:launcherBackupPath -Force -ErrorAction Stop
    } catch {
        $launcherBackupErr = $_.Exception.Message
        $script:launcherBackupPath = ''
        Restore-PublishOnFailure 'cannot back up launcher'
        Fail "cannot back up launcher ${LauncherPath}: $launcherBackupErr"
    }
}
$launcherTmp = $LauncherPath + '.tmp.' + [guid]::NewGuid().ToString('N')
try {
    [System.IO.File]::WriteAllText($launcherTmp, $launcher, (New-Object System.Text.ASCIIEncoding))
    Set-FileAtomic -SourcePath $launcherTmp -DestinationPath $LauncherPath
} catch {
    $launcherWriteErr = $_.Exception.Message
    if (Test-Path -LiteralPath $launcherTmp) { Remove-Item -LiteralPath $launcherTmp -Force -ErrorAction SilentlyContinue }
    Restore-PublishOnFailure 'cannot write launcher'
    Fail "cannot write launcher ${LauncherPath}: $launcherWriteErr"
}
Write-Step "wrote launcher: $LauncherPath"

if (-not (Get-Command opencode -ErrorAction SilentlyContinue)) {
    Write-Warn 'opencode CLI is not on PATH; OpenCodeCli provider calls need opencode on the host PATH.'
}

# --- 4. Start or restart the service and require readiness -------------
$finalStarted = $false
if (-not $NoStart) {
    $restartNeeded = $true
    if (-not $needsBuild) {
        $preReadiness = Get-ServiceReadiness -ExpectedCommit $headSha -TargetBaseUrl $BaseUrl
        $preManagedProcs = Get-ManagedDotnetProcesses
        if ($preReadiness.Ok -and (-not $preManagedProcs.Error) -and (@($preManagedProcs.Processes).Count -gt 0)) {
            $restartNeeded = $false
        }
    }
    if ($restartNeeded) {
        Write-Step 'restarting host-native service (detached via WMI) ...'
        $launchResult = Start-LauncherDetached -LauncherFile $LauncherPath -LaunchPort $Port -ExpectedCommit $headSha -PreviousPort $script:previousMarkerPort -TimeoutSeconds 150
        if (-not $launchResult.Ok) {
            Restore-PublishOnFailure "launcher failed: $($launchResult.Error)"
            Fail "launcher failed: $($launchResult.Error)"
        }
        $verifyDeadline = (Get-Date).AddSeconds(60)
        $verifyResult = $null
        while ((Get-Date) -lt $verifyDeadline) {
            $verifyResult = Get-ServiceReadiness -ExpectedCommit $headSha -TargetBaseUrl $BaseUrl
            if ($verifyResult.Ok) { break }
            Start-Sleep -Milliseconds 500
        }
        if ((-not $verifyResult) -or (-not $verifyResult.Ok)) {
            $verifyReason = if ($verifyResult) { $verifyResult.Reason } else { 'no readiness result' }
            Restore-PublishOnFailure "service readiness verification failed: $verifyReason"
            Fail "service did not pass health/ready/version verification at ${BaseUrl}: $verifyReason"
        }
        $afterManaged = Get-ManagedDotnetProcesses
        if ($afterManaged.Error) {
            Restore-PublishOnFailure "managed process enumeration failed after start: $($afterManaged.Error)"
            Fail "cannot enumerate managed dotnet processes after start: $($afterManaged.Error)"
        }
        if (@($afterManaged.Processes).Count -eq 0) {
            Restore-PublishOnFailure 'service reported ready but no managed process was found'
            Fail "service reported ready at $BaseUrl but no managed dotnet process was found for $PublishDll"
        }
        if (($script:previousMarkerPort -gt 0) -and ($script:previousMarkerPort -ne $Port)) {
            $oldBase = "http://127.0.0.1:$($script:previousMarkerPort)"
            if (Test-HealthHealthy -TargetBaseUrl $oldBase) {
                Restore-PublishOnFailure "previous port $($script:previousMarkerPort) is still healthy"
                Fail "previous service port $($script:previousMarkerPort) is still healthy after migration to $Port; orphan listener detected"
            }
        }
        $finalStarted = $true
    } else {
        Write-Step "service already running and current at $BaseUrl; skipping restart"
        $finalStarted = $true
    }
} else {
    Write-Step 'service not started (-NoStart)'
    if (-not $needsBuild) {
        $noStartReadiness = Get-ServiceReadiness -ExpectedCommit $headSha -TargetBaseUrl $BaseUrl
        $noStartManaged = Get-ManagedDotnetProcesses
        if ($noStartReadiness.Ok -and (-not $noStartManaged.Error) -and (@($noStartManaged.Processes).Count -gt 0)) {
            $finalStarted = $true
        }
    }
}

# Marker is written only after build, launcher write, and start/restart succeed.
$finalPublishInfo = Get-PublishRuntimeInfo -DllPath $PublishDll
if ([string]::IsNullOrWhiteSpace($finalPublishInfo.Sha256)) {
    Restore-PublishOnFailure 'publish output missing after install'
    Fail "publish output missing after install: $PublishDll"
}
if ($finalPublishInfo.Commit -and ($finalPublishInfo.Commit -ne $headSha.ToLowerInvariant())) {
    Restore-PublishOnFailure "publish commit mismatch: $($finalPublishInfo.Commit)"
    Fail "publish ProductVersion commit '$($finalPublishInfo.Commit)' does not match HEAD $headSha"
}
if ($needsBuild -and (-not $finalPublishInfo.Commit)) {
    Write-Warn "publish ProductVersion did not expose a commit suffix for $PublishDll"
}
$nowIso = (Get-Date).ToString('o')
$builtAt = if ($needsBuild) { $nowIso } elseif ($previousBuiltAt) { $previousBuiltAt } else { '' }
$startedAt = if ($finalStarted) { if ((-not $needsBuild) -and $previousStartedAt) { $previousStartedAt } else { $nowIso } } else { $null }
$marker = [pscustomobject]@{
    id = 'opendeepwiki-agent'
    repo = $RepoUrl
    ref = $Ref
    commit = $headSha
    builtCommit = $headSha
    installedAt = $nowIso
    builtAt = $builtAt
    port = $Port
    mcpUrl = "$BaseUrl/api/mcp"
    providers = @('OpenCodeCli')
    patchSha256 = $currentPatchSha256
    builtPatchSha256 = $currentPatchSha256
    publishSha256 = $finalPublishInfo.Sha256
    sourceDigest = $sourceDigest
    started = [bool]$finalStarted
    startedAt = $startedAt
    noStart = [bool]$NoStart
}
$markerTmp = ''
try {
    $markerDir = Split-Path -Parent $InstallMarker
    if (-not [string]::IsNullOrWhiteSpace($markerDir)) {
        New-Item -ItemType Directory -Path $markerDir -Force -ErrorAction Stop | Out-Null
    }
    $markerTmp = $InstallMarker + '.tmp.' + $PID + '.' + [guid]::NewGuid().ToString('N')
    $markerJson = $marker | ConvertTo-Json -Depth 6
    [System.IO.File]::WriteAllText($markerTmp, $markerJson, (New-Object System.Text.ASCIIEncoding))
    if (Test-Path -LiteralPath $InstallMarker) {
        Set-FileAtomic -SourcePath $markerTmp -DestinationPath $InstallMarker
    } else {
        Move-Item -LiteralPath $markerTmp -Destination $InstallMarker -ErrorAction Stop
    }
} catch {
    $markerErr = $_.Exception.Message
    if ($markerTmp -and (Test-Path -LiteralPath $markerTmp)) { Remove-Item -LiteralPath $markerTmp -Force -ErrorAction SilentlyContinue }
    Restore-PublishOnFailure "cannot write install marker: $markerErr"
    Fail "cannot write install marker ${InstallMarker}: $markerErr"
}
Write-Step "wrote install marker: $InstallMarker"
if ($script:backupPublishDir -and (Test-Path -LiteralPath $script:backupPublishDir)) {
    try { Remove-Item -LiteralPath $script:backupPublishDir -Recurse -Force -ErrorAction Stop } catch { Write-Warn "cannot remove previous publish backup $($script:backupPublishDir): $($_.Exception.Message)" }
}
if ($script:launcherBackupPath -and (Test-Path -LiteralPath $script:launcherBackupPath)) {
    try { Remove-Item -LiteralPath $script:launcherBackupPath -Force -ErrorAction Stop } catch { Write-Warn "cannot remove launcher backup $($script:launcherBackupPath): $($_.Exception.Message)" }
}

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
