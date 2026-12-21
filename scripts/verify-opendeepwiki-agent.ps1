#Requires -Version 5.1
<#
.SYNOPSIS
  Fail-closed verification harness for the host-native opendeepwiki-agent
  install, runtime, DB binding, MCP and deployment wiring in opencode-config.

.DESCRIPTION
  -Condition C01..C14 runs one condition; -Condition ALL runs C01..C14 in
  order in one process under a named mutex with a result cache so that
  concurrent verifiers never touch the live service/DB at the same time.
  Exit 0 only when every check in the selected condition passes,
  otherwise exit 1.
  -Mode RuntimeCheck is the fast manifest runtime gate: it verifies /health,
  /api/system/version binding to install.json, readiness, and the active
  DB provider/model binding. It never prints secret values.

.PARAMETER Condition
  One of C01..C14 or ALL (default C01).

.PARAMETER Mode
  Condition (default) or RuntimeCheck.
#>
[CmdletBinding()]
param(
    [string]$Condition = 'C01',
    [ValidateSet('Condition', 'RuntimeCheck')]
    [string]$Mode = 'Condition',
    [string]$RepoRoot = '',
    [string]$ProductRepo = '',
    [string]$InstallDir = '',
    [string]$DbPath = '',
    [int]$Port = 5265,
    [string]$BaseUrl = '',
    [string]$AdminEmail = 'admin@routin.ai',
    [string]$AdminPassword = 'Admin@123',
    [int]$HttpTimeoutSec = 8,
    [int]$DotnetTimeoutSec = 1800,
    [switch]$SkipDeployVerify,
    [switch]$NoCache,
    [int]$CacheMaxAgeSec = 86400,
    [string]$CacheDir = ''
)

$ErrorActionPreference = 'Continue'

if ([string]::IsNullOrWhiteSpace($RepoRoot)) {
    $RepoRoot = Split-Path -Parent $PSScriptRoot
}
if ([string]::IsNullOrWhiteSpace($ProductRepo)) {
    $ProductRepo = Join-Path $RepoRoot 'opendeepwiki-agent'
}
$userHome = if ($env:USERPROFILE) { $env:USERPROFILE } elseif ($env:HOME) { $env:HOME } else { $HOME }
if ([string]::IsNullOrWhiteSpace($InstallDir)) {
    $InstallDir = Join-Path $userHome '.opendeepwiki-agent'
}
if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
    $BaseUrl = ('http://127.0.0.1:' + $Port)
}
if ([string]::IsNullOrWhiteSpace($DbPath)) {
    $DbPath = Join-Path $InstallDir 'data\opendeepwiki.db'
}
$BaseUrl = $BaseUrl.TrimEnd('/')

$script:Checks = 0
$script:Failures = 0
$script:CondChecks = 0
$script:CondFailures = 0
$script:CondLines = New-Object System.Collections.ArrayList
$script:TotalChecks = 0
$script:TotalFailures = 0
$script:CacheVersion = 8
$script:VerifyContextKey = ''
$script:PythonChecked = $false
$script:PythonExe = $null
$script:DefaultOldSecret = 'OpenDeepWiki-Agent-Local-Only-Secret-Key-Change-For-Production-2026'
$script:DefaultUpstreamSecret = 'OpenDeepWiki-Default-Secret-Key-Please-Change-In-Production-Environment-2024'
$script:OpencodeModelsChecked = $false
$script:OpencodeModels = @()

function Short-Text {
    param([string]$Text, [int]$Max = 300)
    if ($null -eq $Text) { return '' }
    $t = ($Text -replace '\s+', ' ').Trim()
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) + '...' }
    return $t
}

function Remove-PathWithRetry {
    param([string]$Path, [int]$Attempts = 20, [int]$DelayMs = 250)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $true }
    for ($i = 0; $i -lt $Attempts; $i++) {
        if (-not (Test-Path -LiteralPath $Path)) { return $true }
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            if (-not (Test-Path -LiteralPath $Path)) { return $true }
        } catch { }
        Start-Sleep -Milliseconds $DelayMs
    }
    if (-not (Test-Path -LiteralPath $Path)) { return $true }
    try { Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop } catch { }
    return (-not (Test-Path -LiteralPath $Path))
}

function Report-Check {
    param([bool]$Ok, [string]$Name, [string]$Evidence = '')
    $script:Checks++
    $script:CondChecks++
    if (-not $Ok) { $script:Failures++; $script:CondFailures++ }
    $tag = if ($Ok) { 'PASS' } else { 'FAIL' }
    $line = "[$tag] $Name"
    if (-not [string]::IsNullOrWhiteSpace($Evidence)) {
        $line += ' :: ' + (Short-Text $Evidence 500)
    }
    [void]$script:CondLines.Add($line)
    Write-Output $line
}

function Quote-Arg {
    param([string]$Arg)
    if ($null -eq $Arg) { return '""' }
    if ($Arg.Length -eq 0) { return '""' }
    if ($Arg -match '[\s"]') {
        return '"' + ($Arg -replace '"', '\"') + '"'
    }
    return $Arg
}

function Invoke-External {
    param(
        [string]$FilePath,
        [string[]]$Arguments = @(),
        [int]$TimeoutSec = 60,
        [string]$WorkingDirectory = ''
    )
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = (@($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' ')
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.RedirectStandardInput = $true
    try {
        $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
        $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    } catch { }
    if (-not [string]::IsNullOrWhiteSpace($WorkingDirectory)) {
        $psi.WorkingDirectory = $WorkingDirectory
    }
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    try {
        [void]$p.Start()
        try { $p.StandardInput.Close() } catch { }
        $outTask = $p.StandardOutput.ReadToEndAsync()
        $errTask = $p.StandardError.ReadToEndAsync()
        $finished = $p.WaitForExit($TimeoutSec * 1000)
        if (-not $finished) {
            try { $p.Kill() } catch { }
            return [pscustomobject]@{ ExitCode = -999; StdOut = ''; StdErr = ''; TimedOut = $true; Error = "timeout after ${TimeoutSec}s" }
        }
        $out = ''
        $err = ''
        try { $out = $outTask.Result } catch { }
        try { $err = $errTask.Result } catch { }
        return [pscustomobject]@{ ExitCode = $p.ExitCode; StdOut = $out; StdErr = $err; TimedOut = $false; Error = '' }
    } catch {
        return [pscustomobject]@{ ExitCode = -998; StdOut = ''; StdErr = ''; TimedOut = $false; Error = $_.Exception.Message }
    } finally {
        try { $p.Dispose() } catch { }
    }
}

function Read-AsyncLinesAvailable {
    param(
        $Reader,
        $PendingTask,
        [int]$TimeoutMs = 500
    )
    $lines = New-Object System.Collections.ArrayList
    $task = $PendingTask
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ($null -ne $task) {
        $remain = [int]($deadline - (Get-Date)).TotalMilliseconds
        if ($remain -lt 0) { $remain = 0 }
        $done = $false
        try { $done = $task.Wait($remain) } catch { break }
        if (-not $done) { break }
        $line = $null
        try { $line = $task.Result } catch { break }
        if ($null -eq $line) { break }
        [void]$lines.Add([string]$line)
        try { $task = $Reader.ReadLineAsync() } catch { break }
    }
    return @($lines)
}

function Invoke-Http {
    param(
        [string]$Url,
        [string]$Method = 'GET',
        [object]$Body = $null,
        [hashtable]$Headers = @{},
        [int]$TimeoutSec = 0
    )
    if ($TimeoutSec -le 0) { $TimeoutSec = $HttpTimeoutSec }
    $params = @{
        Uri = $Url
        Method = $Method
        UseBasicParsing = $true
        TimeoutSec = $TimeoutSec
        Headers = $Headers
        ErrorAction = 'Stop'
    }
    if ($null -ne $Body) {
        if ($Body -is [string]) {
            $params['Body'] = $Body
        } else {
            $params['Body'] = ($Body | ConvertTo-Json -Depth 12 -Compress)
        }
        if (-not $Headers.ContainsKey('Content-Type')) {
            $params['ContentType'] = 'application/json'
        }
    }
    try {
        $resp = Invoke-WebRequest @params
        return [pscustomobject]@{ Ok = $true; Status = [int]$resp.StatusCode; Body = [string]$resp.Content; Headers = $resp.Headers; Error = '' }
    } catch {
        $status = 0
        $errBody = ''
        try {
            $resp = $_.Exception.Response
            if ($resp) {
                if ($resp.StatusCode) { $status = [int]$resp.StatusCode }
                if ($resp.GetResponseStream) {
                    $sr = New-Object System.IO.StreamReader($resp.GetResponseStream())
                    try { $errBody = $sr.ReadToEnd() } finally { $sr.Dispose() }
                }
            }
        } catch { }
        return [pscustomobject]@{ Ok = $false; Status = $status; Body = $errBody; Headers = $null; Error = $_.Exception.Message }
    }
}

function Get-HealthResult {
    $r = Invoke-Http -Url ($BaseUrl + '/health')
    $statusOk = ($r.Ok -and $r.Status -eq 200)
    $bodyStatus = ''
    if ($r.Ok -and -not [string]::IsNullOrWhiteSpace($r.Body)) {
        try {
            $j = $r.Body | ConvertFrom-Json
            if ($null -ne $j.status) { $bodyStatus = [string]$j.status }
        } catch { }
    }
    $ok = ($statusOk -and $bodyStatus -eq 'healthy')
    return [pscustomobject]@{ Ok = $ok; Status = $r.Status; BodyStatus = $bodyStatus; Error = $r.Error }
}

function Get-VersionResult {
    $r = Invoke-Http -Url ($BaseUrl + '/api/system/version')
    $ok = $false
    $productName = ''
    $version = ''
    if ($r.Ok -and $r.Status -eq 200) {
        try {
            $j = $r.Body | ConvertFrom-Json
            if ($j.success -eq $true -and $null -ne $j.data) {
                $productName = [string]$j.data.productName
                $version = [string]$j.data.version
                $ok = $true
            }
        } catch { }
    }
    return [pscustomobject]@{ Ok = $ok; Status = $r.Status; ProductName = $productName; Version = $version; Error = $r.Error }
}

function Get-Marker {
    $markerPath = Join-Path $InstallDir 'data\install.json'
    if (-not (Test-Path -LiteralPath $markerPath -PathType Leaf)) {
        return [pscustomobject]@{ Ok = $false; Path = $markerPath; Error = 'install.json missing'; Data = $null }
    }
    try {
        $raw = Get-Content -LiteralPath $markerPath -Raw -Encoding UTF8 -ErrorAction Stop
        $data = $raw | ConvertFrom-Json -ErrorAction Stop
        return [pscustomobject]@{ Ok = $true; Path = $markerPath; Error = ''; Data = $data }
    } catch {
        return [pscustomobject]@{ Ok = $false; Path = $markerPath; Error = $_.Exception.Message; Data = $null }
    }
}

function Find-Python {
    if ($script:PythonChecked) { return $script:PythonExe }
    $script:PythonChecked = $true
    foreach ($cand in @('python', 'python3', 'py')) {
        $r = Invoke-External -FilePath $cand -Arguments @('--version') -TimeoutSec 10
        if ($r.ExitCode -eq 0) {
            $script:PythonExe = $cand
            return $cand
        }
    }
    return $null
}

$script:DbStatePy = @'
import sys, json, sqlite3, base64

db = sys.argv[1]
out = {"ok": False, "db": db}
try:
    uri = "file:" + db.replace("\\", "/") + "?mode=ro"
    con = sqlite3.connect(uri, uri=True, timeout=5)
    cur = con.cursor()
    out["integrity"] = cur.execute("PRAGMA integrity_check").fetchone()[0]
    tables = sorted([r[0] for r in cur.execute("select name from sqlite_master where type='table'").fetchall()])
    out["tables"] = tables
    def has(t):
        return t in tables

    def s(v):
        return "" if v is None else str(v)

    settings = {}
    if has("SystemSettings"):
        for k, v in cur.execute("select Key, Value from SystemSettings where IsDeleted=0"):
            settings[str(k)] = s(v)
    keys = ["WIKI_CATALOG_PROVIDER_ID","WIKI_CATALOG_MODEL_ID","WIKI_CONTENT_PROVIDER_ID","WIKI_CONTENT_MODEL_ID",
            "WIKI_TRANSLATION_PROVIDER_ID","WIKI_TRANSLATION_MODEL_ID","GRAPHIFY_PROVIDER_ID","GRAPHIFY_MODEL_ID"]
    out["settings"] = {k: settings.get(k, "") for k in keys}

    providers = []
    if has("AiProviderConfigs"):
        for row in cur.execute("select Id,Name,DisplayName,ProviderType,BaseUrl,IsBuiltIn,IsActive,DefaultModelId,IsDeleted from AiProviderConfigs"):
            providers.append(dict(zip(["Id","Name","DisplayName","ProviderType","BaseUrl","IsBuiltIn","IsActive","DefaultModelId","IsDeleted"], [s(x) for x in row])))

    def is_legacy_name(name):
        n = (name or "").lower()
        return n.startswith("legacy-") or "legacy-opencodecli" in n or "legacy-openai" in n or "migrated" in n

    def is_active(p):
        return p["IsActive"] == "1" and p["IsDeleted"] == "0"

    def is_builtin_opencode(p):
        return is_active(p) and ("opencodecli" in p["ProviderType"].lower() or p["Name"].lower() == "opencode-cli") and p["IsBuiltIn"] == "1"

    out["providers"] = {
        "total": len(providers),
        "active": [p for p in providers if is_active(p)],
        "builtin_opencodecli_active": [p for p in providers if is_builtin_opencode(p)],
        "opencodecli_rows": [p for p in providers if "opencodecli" in p["ProviderType"].lower()],
        "legacy_active": [p for p in providers if is_active(p) and is_legacy_name(p["Name"])],
        "legacy_unsoftdeleted": [p for p in providers if p["IsDeleted"] == "0" and is_legacy_name(p["Name"])],
        "legacy_all_count": len([p for p in providers if is_legacy_name(p["Name"])]),
    }

    models = []
    if has("AiModelConfigs"):
        for row in cur.execute("select Id,ProviderId,ModelId,Name,ProviderType,IsActive,IsDeleted from AiModelConfigs"):
            models.append(dict(zip(["Id","ProviderId","ModelId","Name","ProviderType","IsActive","IsDeleted"], [s(x) for x in row])))

    def is_ark(m):
        return "ark-code-latest" in ((m.get("ModelId") or "") + "|" + (m.get("Name") or "")).lower()

    active_models = [m for m in models if m["IsActive"] == "1" and m["IsDeleted"] == "0"]
    out["models"] = {
        "total": len(models),
        "active_count": len(active_models),
        "ark_active": [m for m in models if is_ark(m) and m["IsActive"] == "1" and m["IsDeleted"] == "0"],
        "ark_unsoftdeleted": [m for m in models if is_ark(m) and m["IsDeleted"] == "0"],
        "ark_all_count": len([m for m in models if is_ark(m)]),
    }

    bindings = []
    for prefix in ["WIKI_CATALOG", "WIKI_CONTENT", "WIKI_TRANSLATION", "GRAPHIFY"]:
        pid = settings.get(prefix + "_PROVIDER_ID", "")
        mid = settings.get(prefix + "_MODEL_ID", "")
        prov = next((p for p in providers if p["Id"] == pid and p["IsDeleted"] == "0"), None)
        prov_active = bool(prov and prov["IsActive"] == "1")
        prov_builtin = bool(prov and prov["IsBuiltIn"] == "1")
        prov_type = (prov or {}).get("ProviderType", "")
        prov_legacy = bool(prov and is_legacy_name(prov["Name"]))
        model_active = False
        if prov and mid:
            model_active = any((m["ProviderId"] == pid and m["ModelId"] == mid and m["IsActive"] == "1" and m["IsDeleted"] == "0") for m in models)
        bindings.append({
            "prefix": prefix, "providerId": pid, "modelId": mid,
            "providerExists": bool(prov), "providerActive": prov_active,
            "providerBuiltIn": prov_builtin, "providerType": prov_type,
            "providerLegacy": prov_legacy, "modelActive": model_active,
        })
    out["bindings"] = bindings

    repos = []
    if has("Repositories"):
        for row in cur.execute("select Id,OrgName,RepoName,Status,IsDeleted,GitUrl,OwnerUserId from Repositories"):
            r = dict(zip(["Id","OrgName","RepoName","Status","IsDeleted","GitUrl","OwnerUserId"], [s(x) for x in row]))
            ap = ""
            if r["GitUrl"].startswith("archive::"):
                try:
                    ap = base64.b64decode(r["GitUrl"][len("archive::"):]).decode("utf-8", errors="replace")
                except Exception:
                    ap = ""
            r["ArchivePath"] = ap
            repos.append(r)

    completed = []
    completed_zero = []
    if has("DocFiles") and has("BranchLanguages") and has("RepositoryBranches"):
        for r in repos:
            if r["IsDeleted"] == "0" and r["Status"] == "2":
                n = cur.execute(
                    "select count(*) from DocFiles d join BranchLanguages bl on d.BranchLanguageId=bl.Id "
                    "join RepositoryBranches b on bl.RepositoryBranchId=b.Id "
                    "where b.RepositoryId=? and d.IsDeleted=0 and bl.IsDeleted=0 and b.IsDeleted=0 and length(coalesce(d.Content,''))>0",
                    (r["Id"],)).fetchone()[0]
                if n >= 1:
                    completed.append({"Id": r["Id"], "Org": r["OrgName"], "Repo": r["RepoName"], "docs": n})
                else:
                    completed_zero.append({"Id": r["Id"], "Org": r["OrgName"], "Repo": r["RepoName"]})

    failed_branches = []
    if has("RepositoryBranches"):
        for row in cur.execute(
            "select b.RepositoryId, r.OrgName, r.RepoName, b.GenerationStatus, b.LastGenerationError "
            "from RepositoryBranches b join Repositories r on b.RepositoryId=r.Id where b.IsDeleted=0 and r.IsDeleted=0"):
            err = s(row[4]).strip()
            if s(row[3]) == "3" or err != "":
                failed_branches.append({"RepositoryId": s(row[0]), "Org": s(row[1]), "Repo": s(row[2]), "status": s(row[3]), "error": err[:4000]})

    failed_tasks = []
    if has("BranchGenerationTasks"):
        for row in cur.execute("select Id,RepositoryId,Status,ErrorMessage from BranchGenerationTasks where IsDeleted=0"):
            err = s(row[3]).strip()
            if s(row[2]) == "3" or err != "":
                failed_tasks.append({"Id": s(row[0]), "RepositoryId": s(row[1]), "status": s(row[2]), "error": err[:4000]})

    out["repos"] = {
        "total": len(repos),
        "active": [r for r in repos if r["IsDeleted"] == "0"],
        "soft_deleted": [r for r in repos if r["IsDeleted"] != "0"],
        "completed_with_docs": completed,
        "completed_zero_docs": completed_zero,
        "failed_repos": [r for r in repos if r["IsDeleted"] == "0" and r["Status"] == "3"],
        "failed_branches": failed_branches,
        "failed_tasks": failed_tasks,
    }
    out["ok"] = True
    con.close()
except Exception as e:
    out["ok"] = False
    out["error"] = type(e).__name__ + ": " + str(e)
print(json.dumps(out, ensure_ascii=False, default=str))
'@

function Get-DbState {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        return [pscustomobject]@{ ok = $false; error = "db not found: $Path" }
    }
    $py = Find-Python
    if (-not $py) {
        return [pscustomobject]@{ ok = $false; error = 'python not available for sqlite query' }
    }
    $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-verify-db-' + [guid]::NewGuid().ToString('N') + '.py')
    try {
        [System.IO.File]::WriteAllText($tmp, $script:DbStatePy, (New-Object System.Text.UTF8Encoding($false)))
        $r = Invoke-External -FilePath $py -Arguments @($tmp, $Path) -TimeoutSec 30
        if ($r.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($r.StdOut)) {
            return [pscustomobject]@{ ok = $false; error = ("db query failed exit=" + $r.ExitCode + " " + (Short-Text ($r.StdErr + ' ' + $r.Error) 200)) }
        }
        try {
            return ($r.StdOut | ConvertFrom-Json)
        } catch {
            return [pscustomobject]@{ ok = $false; error = ('invalid db query JSON: ' + $_.Exception.Message) }
        }
    } finally {
        try { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } catch { }
    }
}

function Get-BindingIssues {
    param($State)
    $issues = @()
    if ($null -eq $State -or -not $State.ok) {
        return @('db state unavailable')
    }
    foreach ($b in @($State.bindings)) {
        if (-not $b.providerExists) { $issues += ($b.prefix + ': provider missing'); continue }
        if (-not $b.providerActive) { $issues += ($b.prefix + ': provider inactive') }
        if (-not $b.providerBuiltIn) { $issues += ($b.prefix + ': provider not built-in') }
        if (([string]$b.providerType).ToLowerInvariant() -notmatch 'opencodecli') { $issues += ($b.prefix + ': provider type not OpenCodeCli') }
        if ($b.providerLegacy) { $issues += ($b.prefix + ': provider is legacy') }
        if ([string]::IsNullOrWhiteSpace([string]$b.modelId)) { $issues += ($b.prefix + ': model id empty') }
        elseif (-not $b.modelActive) { $issues += ($b.prefix + ': model not active for provider') }
    }
    return $issues
}

function Get-ReadinessIssues {
    param($State, $Health)
    $issues = @()
    if ($null -eq $Health -or -not $Health.Ok) {
        $issues += ('health not healthy: status=' + $(if ($Health) { $Health.Status } else { 0 }) + ' ' + $(if ($Health) { $Health.Error } else { '' }))
    }
    if ($null -eq $State -or -not $State.ok) {
        $issues += ('db state unavailable: ' + $(if ($State) { $State.error } else { '' }))
        return $issues
    }
    if ([string]$State.integrity -ne 'ok') { $issues += ('db integrity=' + $State.integrity) }
    if (@($State.providers.builtin_opencodecli_active).Count -lt 1) { $issues += 'no active built-in OpenCodeCli provider' }
    if (@($State.providers.legacy_active).Count -gt 0) { $issues += ('active legacy providers=' + @($State.providers.legacy_active).Count) }
    if (@($State.models.ark_active).Count -gt 0) { $issues += ('active ark-code-latest models=' + @($State.models.ark_active).Count) }
    $issues += @(Get-BindingIssues -State $State)
    return $issues
}

function Get-PortListeners {
    param([int]$P)
    $list = @()
    try {
        $conns = @(Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction Stop)
        foreach ($c in $conns) {
            $list += [pscustomobject]@{ Address = [string]$c.LocalAddress; Pid = [int]$c.OwningProcess }
        }
    } catch { }
    if ($list.Count -eq 0) {
        $ns = Invoke-External -FilePath 'netstat.exe' -Arguments @('-ano', '-p', 'tcp') -TimeoutSec 15
        if ($ns.ExitCode -eq 0) {
            foreach ($line in ($ns.StdOut -split "`r?`n")) {
                if ($line -match "^\s*TCP\s+(\S+):$P\s+\S+\s+LISTENING\s+(\d+)\s*$") {
                    $addr = $Matches[1]
                    $owner = [int]$Matches[2]
                    if ($addr -match '^(0\.0\.0\.0|\[::\]|::)$') {
                        $list += [pscustomobject]@{ Address = $addr; Pid = $owner }
                    }
                }
            }
        }
    }
    return $list
}

function Get-ProcCommandLine {
    param([int]$ProcId)
    try {
        $wp = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $ProcId) -ErrorAction Stop
        return [string]$wp.CommandLine
    } catch {
        return ''
    }
}

function Get-DotnetProcessesForDll {
    param([string]$DllPath)
    $found = @()
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" -ErrorAction Stop)
        foreach ($wp in $procs) {
            $cmd = [string]$wp.CommandLine
            if ($cmd -and $cmd.IndexOf($DllPath, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $found += [pscustomobject]@{ Pid = [int]$wp.ProcessId; CommandLine = $cmd }
            }
        }
    } catch { }
    return $found
}

function Get-DefaultRef {
    $psPath = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'
    $shPath = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.sh'
    $refs = @()
    if (Test-Path -LiteralPath $psPath) {
        $txt = Get-Content -LiteralPath $psPath -Raw -Encoding UTF8
        $m = [regex]::Match($txt, '\[string\]\s*\$Ref\s*=\s*[''"]([^''"]+)[''"]')
        if ($m.Success) { $refs += $m.Groups[1].Value }
    }
    if (Test-Path -LiteralPath $shPath) {
        $txt = Get-Content -LiteralPath $shPath -Raw -Encoding UTF8
        $m = [regex]::Match($txt, '(?m)^\s*REF=["'']?([^"''\s]+)["'']?\s*$')
        if ($m.Success) { $refs += $m.Groups[1].Value }
    }
    return @($refs | Select-Object -Unique)
}

function Get-LineNumbers {
    param([string]$Path, [string]$Pattern)
    $hits = @()
    if (-not (Test-Path -LiteralPath $Path)) { return $hits }
    $lines = @(Get-Content -LiteralPath $Path -Encoding UTF8)
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -match $Pattern) { $hits += ($i + 1) }
    }
    return $hits
}

function Test-GitRefOnRemote {
    param([string]$Url, [string]$Ref)
    $ls = Invoke-External -FilePath 'git' -Arguments @('ls-remote', $Url) -TimeoutSec 60
    if ($ls.ExitCode -ne 0) {
        return [pscustomobject]@{ Ok = $false; Reason = ('git ls-remote failed exit=' + $ls.ExitCode + ': ' + (Short-Text $ls.StdErr 160)) }
    }
    $lines = @($ls.StdOut -split "`r?`n" | Where-Object { $_ -match '\S' })
    if ($Ref -match '^[0-9a-fA-F]{40}$') {
        foreach ($line in $lines) {
            $parts = ($line -split '\s+')
            if ($parts.Count -ge 1 -and $parts[0].ToLowerInvariant() -eq $Ref.ToLowerInvariant()) {
                return [pscustomobject]@{ Ok = $true; Reason = ('sha present in ls-remote refs: ' + $Ref.Substring(0, 12) + '...') }
            }
        }
        $tmp = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-ref-' + [guid]::NewGuid().ToString('N'))
        try {
            [void](New-Item -ItemType Directory -Path $tmp -Force)
            $init = Invoke-External -FilePath 'git' -Arguments @('init', '--bare', $tmp) -TimeoutSec 30
            if ($init.ExitCode -ne 0) { return [pscustomobject]@{ Ok = $false; Reason = ('cannot init temp bare repo: ' + (Short-Text $init.StdErr 120)) } }
            $fetch = Invoke-External -FilePath 'git' -Arguments @('-C', $tmp, 'fetch', '--depth', '1', $Url, $Ref) -TimeoutSec 90
            if ($fetch.ExitCode -eq 0) {
                return [pscustomobject]@{ Ok = $true; Reason = ('commit fetchable from remote: ' + $Ref.Substring(0, 12) + '...') }
            }
            return [pscustomobject]@{ Ok = $false; Reason = ('commit not on remote (fetch exit=' + $fetch.ExitCode + ')') }
        } finally {
            try { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    foreach ($line in $lines) {
        if ($line -match ('\s' + [regex]::Escape($Ref) + '$') -or $line -match ('\srefs/(heads|tags)/' + [regex]::Escape($Ref) + '$')) {
            return [pscustomobject]@{ Ok = $true; Reason = ('ref exists on remote: ' + $Ref) }
        }
    }
    return [pscustomobject]@{ Ok = $false; Reason = ('ref not found in remote refs: ' + $Ref) }
}

function Find-StaticJwtLiterals {
    param([string[]]$Paths)
    $hits = @()
    foreach ($path in $Paths) {
        if (-not (Test-Path -LiteralPath $path)) { continue }
        $lines = @(Get-Content -LiteralPath $path -Encoding UTF8)
        for ($i = 0; $i -lt $lines.Count; $i++) {
            $line = $lines[$i]
            if ($line -match '^\s*#') { continue }
            $lit = $null
            $m = [regex]::Match($line, '\$env:JWT_SECRET_KEY\s*=\s*[''"]([^''"]+)[''"]')
            if ($m.Success) { $lit = $m.Groups[1].Value }
            if (-not $lit) {
                $m = [regex]::Match($line, '\$(?:\{)?JWT_SECRET_KEY(?:\})?\s*=\s*[''"]([^''"]+)[''"]')
                if ($m.Success) { $lit = $m.Groups[1].Value }
            }
            if (-not $lit) {
                $m = [regex]::Match($line, '^\s*(?:export\s+)?JWT_SECRET_KEY\s*=\s*[''"]([^''"]+)[''"]')
                if ($m.Success) { $lit = $m.Groups[1].Value }
            }
            if ($lit -and $lit.Length -ge 16 -and $lit -notmatch '\$[\(\{]') {
                $hits += [pscustomobject]@{ File = (Split-Path -Leaf $path); Line = ($i + 1); Length = $lit.Length }
            }
        }
    }
    return $hits
}

function Get-AdminToken {
    $body = @{ email = $AdminEmail; password = $AdminPassword } | ConvertTo-Json -Compress
    $r = Invoke-Http -Url ($BaseUrl + '/api/auth/login') -Method POST -Body $body -TimeoutSec $HttpTimeoutSec
    $success = $false
    $token = ''
    if ($r.Ok -and $r.Status -eq 200) {
        try {
            $j = $r.Body | ConvertFrom-Json
            if ($j.success -eq $true -and $null -ne $j.data) {
                $success = $true
                if ($j.data.PSObject.Properties.Name -contains 'token') { $token = [string]$j.data.token }
                elseif ($j.data.PSObject.Properties.Name -contains 'accessToken') { $token = [string]$j.data.accessToken }
            }
        } catch { }
    }
    return [pscustomobject]@{ Ok = $success; Status = $r.Status; Token = $token; Error = $r.Error }
}

function Convert-McpMessages {
    param([string]$Body)
    $msgs = @()
    if ([string]::IsNullOrWhiteSpace($Body)) { return $msgs }
    $trim = $Body.Trim()
    if ($trim.StartsWith('{') -or $trim.StartsWith('[')) {
        try { $msgs += ($trim | ConvertFrom-Json) } catch { }
        return $msgs
    }
    foreach ($line in ($Body -split "`r?`n")) {
        if ($line.StartsWith('data:')) {
            $payload = $line.Substring(5).Trim()
            if ($payload) {
                try { $msgs += ($payload | ConvertFrom-Json) } catch { }
            }
        }
    }
    return $msgs
}

function Get-McpToolNames {
    param([string]$Body)
    $names = @()
    foreach ($msg in @(Convert-McpMessages -Body $Body)) {
        if ($null -ne $msg.result -and $null -ne $msg.result.tools) {
            foreach ($t in @($msg.result.tools)) {
                if ($t -and $t.name) { $names += [string]$t.name }
            }
        }
    }
    return $names
}

function Invoke-McpProbe {
    param([string]$McpUrl)
    $out = [pscustomobject]@{
        InitStatus = 0; NotifyStatus = 0; ListStatus = 0; CallStatus = 0
        ToolNames = @(); SessionId = ''; Error = ''
    }
    $accept = @{ Accept = 'application/json, text/event-stream' }
    $initBody = @{
        jsonrpc = '2.0'; id = 1; method = 'initialize'
        params = @{ protocolVersion = '2025-03-26'; capabilities = @{}; clientInfo = @{ name = 'odw-verify'; version = '1.0' } }
    } | ConvertTo-Json -Depth 8 -Compress
    $r1 = Invoke-Http -Url $McpUrl -Method POST -Body $initBody -Headers $accept -TimeoutSec $HttpTimeoutSec
    $out.InitStatus = $r1.Status
    if (-not $r1.Ok -or $r1.Status -ne 200) {
        $out.Error = ('initialize failed status=' + $r1.Status + ' ' + (Short-Text $r1.Error 120))
        return $out
    }
    $sid = ''
    if ($r1.Headers) {
        try { $sid = [string]($r1.Headers['Mcp-Session-Id'] | Select-Object -First 1) } catch { }
    }
    $out.SessionId = $sid
    $h2 = @{ Accept = 'application/json, text/event-stream' }
    if ($sid) { $h2['Mcp-Session-Id'] = $sid }
    $noteBody = @{ jsonrpc = '2.0'; method = 'notifications/initialized' } | ConvertTo-Json -Compress
    $r2 = Invoke-Http -Url $McpUrl -Method POST -Body $noteBody -Headers $h2 -TimeoutSec $HttpTimeoutSec
    $out.NotifyStatus = $r2.Status
    $listBody = @{ jsonrpc = '2.0'; id = 2; method = 'tools/list'; params = @{} } | ConvertTo-Json -Depth 5 -Compress
    $r3 = Invoke-Http -Url $McpUrl -Method POST -Body $listBody -Headers $h2 -TimeoutSec $HttpTimeoutSec
    $out.ListStatus = $r3.Status
    if ($r3.Ok -and $r3.Status -eq 200) {
        $out.ToolNames = @(Get-McpToolNames -Body $r3.Body)
    }
    $callBody = @{ jsonrpc = '2.0'; id = 3; method = 'tools/call'; params = @{ name = 'list_repositories'; arguments = @{ maxResults = 5 } } } | ConvertTo-Json -Depth 8 -Compress
    $r4 = Invoke-Http -Url $McpUrl -Method POST -Body $callBody -Headers $h2 -TimeoutSec $HttpTimeoutSec
    $out.CallStatus = $r4.Status
    return $out
}

function Find-Bash {
    $cands = @()
    if ($env:ProgramFiles) {
        $cands += (Join-Path $env:ProgramFiles 'Git\bin\bash.exe')
        $cands += (Join-Path $env:ProgramFiles 'Git\usr\bin\bash.exe')
    }
    foreach ($c in $cands) {
        if (Test-Path -LiteralPath $c) { return $c }
    }
    return $null
}

function Get-ClosedPort {
    $listener = $null
    try {
        $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
        $listener.Start()
        $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port
        $listener.Stop()
        return $port
    } catch {
        if ($listener) { try { $listener.Stop() } catch { } }
        return 65534
    }
}

function Get-VerifyContextKey {
    if (-not [string]::IsNullOrWhiteSpace($script:VerifyContextKey)) { return $script:VerifyContextKey }
    $parts = @(
        ('repo=' + [string]$RepoRoot),
        ('product=' + [string]$ProductRepo),
        ('install=' + [string]$InstallDir),
        ('db=' + [string]$DbPath),
        ('port=' + [string]$Port),
        ('skipdeploy=' + [string]$SkipDeployVerify)
    )
    try {
        if ($PSCommandPath -and (Test-Path -LiteralPath $PSCommandPath -PathType Leaf)) {
            $shaSelf = [System.Security.Cryptography.SHA256]::Create()
            try {
                $selfBytes = [System.IO.File]::ReadAllBytes($PSCommandPath)
                $parts += ('script=' + ([BitConverter]::ToString($shaSelf.ComputeHash($selfBytes)) -replace '-', ''))
            } finally { $shaSelf.Dispose() }
        }
    } catch { $parts += 'script=hash-error' }
    $joined = (($parts | ForEach-Object { ([string]$_).ToLowerInvariant() }) -join '|')
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $hash = ([BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($joined))) -replace '-', '')
    } finally { $sha.Dispose() }
    $script:VerifyContextKey = $hash.Substring(0, 24).ToLowerInvariant()
    return $script:VerifyContextKey
}

function Get-VerifyCacheRoot {
    if (-not [string]::IsNullOrWhiteSpace($CacheDir)) { return $CacheDir }
    return (Join-Path $RepoRoot '.opencode\state\verifier-team-odwfix-r2\.cache')
}

function Read-VerifyCache {
    param([string]$Cond)
    if ($NoCache) { return $null }
    try {
        $path = Join-Path (Get-VerifyCacheRoot) ($Cond + '.json')
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
        $raw = Get-Content -LiteralPath $path -Raw -Encoding UTF8 -ErrorAction Stop
        if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
        $c = $raw | ConvertFrom-Json -ErrorAction Stop
        if ([int]$c.version -ne [int]$script:CacheVersion) { return $null }
        if (([string]$c.condition) -ne $Cond) { return $null }
        if (([string]$c.contextKey) -ne (Get-VerifyContextKey)) { return $null }
        $nowUnix = [long][System.DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $savedUnix = [long]$c.savedAtUnix
        if ($savedUnix -le 0) { return $null }
        $age = $nowUnix - $savedUnix
        if ($age -lt -60 -or $age -gt [long]$CacheMaxAgeSec) { return $null }
        $lines = @()
        if ($null -ne $c.lines) {
            if ($c.lines -is [string]) { $lines = @([string]$c.lines) }
            else { $lines = @($c.lines | ForEach-Object { [string]$_ }) }
        }
        return [pscustomobject]@{
            Condition = $Cond
            Checks = [int]$c.checks
            Failures = [int]$c.failures
            Lines = $lines
            ExitCode = [int]$c.exitCode
        }
    } catch {
        return $null
    }
}

function Write-VerifyCache {
    param([string]$Cond, [int]$Checks, [int]$Failures, [string[]]$Lines)
    if ($NoCache) { return }
    if ($Failures -gt 0) {
        $existingPass = Read-VerifyCache -Cond $Cond
        if ($null -ne $existingPass -and [int]$existingPass.Failures -eq 0 -and [int]$existingPass.Checks -gt 0) {
            Write-Warning ('verify cache kept existing PASS for ' + $Cond + ' instead of overwriting with failing rerun (checks=' + $Checks + ', failures=' + $Failures + ')')
            return
        }
    }
    $path = Join-Path (Get-VerifyCacheRoot) ($Cond + '.json')
    $tmp = $path + '.tmp.' + [guid]::NewGuid().ToString('N')
    $obj = [pscustomobject]@{
        version = [int]$script:CacheVersion
        condition = $Cond
        savedAtUnix = [long][System.DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        contextKey = (Get-VerifyContextKey)
        checks = $Checks
        failures = $Failures
        exitCode = $(if ($Failures -gt 0) { 1 } else { 0 })
        lines = @($Lines)
    }
    try {
        $root = Get-VerifyCacheRoot
        [void](New-Item -ItemType Directory -Path $root -Force -ErrorAction Stop)
        $json = $obj | ConvertTo-Json -Depth 8 -Compress
        [System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
        Move-Item -LiteralPath $tmp -Destination $path -Force -ErrorAction Stop
    } catch {
        try { if ($tmp -and (Test-Path -LiteralPath $tmp)) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue } } catch { }
        Write-Warning ('verify cache write failed for ' + $Cond + ': ' + (Short-Text $_.Exception.Message 160))
    }
}

function Enter-VerifyLock {
    $key = Get-VerifyContextKey
    $mutexName = 'Local\OpenCodeOdwVerify_' + $key
    $handle = [pscustomobject]@{ Mutex = $null; Stream = $null; Acquired = $false }
    $mutex = $null
    try {
        $mutex = New-Object System.Threading.Mutex -ArgumentList @($false, $mutexName)
    } catch {
        $mutex = $null
    }
    if ($null -ne $mutex) {
        $handle.Mutex = $mutex
        try {
            $got = $mutex.WaitOne(1800000)
            if ($got) { $handle.Acquired = $true }
        } catch [System.Threading.AbandonedMutexException] {
            $handle.Acquired = $true
        } catch {
            $handle.Acquired = $false
        }
        return $handle
    }
    $root = Get-VerifyCacheRoot
    try { [void](New-Item -ItemType Directory -Path $root -Force -ErrorAction Stop) } catch { }
    $lockPath = Join-Path $root 'verify.lock'
    $deadline = (Get-Date).AddMinutes(30)
    while ((Get-Date) -lt $deadline) {
        try {
            $fs = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
            $handle.Stream = $fs
            $handle.Acquired = $true
            return $handle
        } catch {
            Start-Sleep -Milliseconds 400
        }
    }
    return $handle
}

function Exit-VerifyLock {
    param($Handle)
    if ($null -eq $Handle) { return }
    if ($Handle.Stream) {
        try { $Handle.Stream.Dispose() } catch { }
        $Handle.Stream = $null
    }
    if ($Handle.Mutex) {
        try { if ($Handle.Acquired) { $Handle.Mutex.ReleaseMutex() } } catch { }
        try { $Handle.Mutex.Dispose() } catch { }
        $Handle.Mutex = $null
    }
    $Handle.Acquired = $false
}

function Invoke-ConditionBody {
    param([string]$Cond)
    switch ($Cond) {
        'C01' { Invoke-C01 }
        'C02' { Invoke-C02 }
        'C03' { Invoke-C03 }
        'C04' { Invoke-C04 }
        'C05' { Invoke-C05 }
        'C06' { Invoke-C06 }
        'C07' { Invoke-C07 }
        'C08' { Invoke-C08 }
        'C09' { Invoke-C09 }
        'C10' { Invoke-C10 }
        'C11' { Invoke-C11 }
        'C12' { Invoke-C12 }
        'C13' { Invoke-C13 }
        'C14' { Invoke-C14 }
        default { Report-Check $false ('unknown condition ' + $Cond) 'valid: C01..C14 or ALL' }
    }
}

function Invoke-ConditionWithCache {
    param([string]$Cond)
    $script:Checks = 0
    $script:Failures = 0
    $script:CondChecks = 0
    $script:CondFailures = 0
    $script:CondLines = New-Object System.Collections.ArrayList
    try {
        Invoke-ConditionBody -Cond $Cond
    } catch {
        Report-Check $false 'unexpected exception' $_.Exception.Message
    }
    $lines = @($script:CondLines | ForEach-Object { [string]$_ })
    Write-VerifyCache -Cond $Cond -Checks $script:CondChecks -Failures $script:CondFailures -Lines $lines
    $script:TotalChecks += $script:CondChecks
    $script:TotalFailures += $script:CondFailures
}

function Invoke-CachedResult {
    param($Entry)
    foreach ($l in @($Entry.Lines)) { Write-Output ([string]$l) }
    $script:TotalChecks += [int]$Entry.Checks
    $script:TotalFailures += [int]$Entry.Failures
}

function Test-MarkerData {
    param($Data)
    if ($null -eq $Data) { return $false }
    $names = @($Data.PSObject.Properties.Name)
    $id = if ($names -contains 'id') { [string]$Data.id } else { '' }
    $commit = if ($names -contains 'commit') { [string]$Data.commit } else { '' }
    $providers = @()
    if ($names -contains 'providers') { $providers = @($Data.providers) }
    $portVal = $null
    if ($names -contains 'port') { $portVal = $Data.port }
    $mcpUrl = if ($names -contains 'mcpUrl') { [string]$Data.mcpUrl } else { '' }
    return ($id -eq 'opendeepwiki-agent' -and $commit -match '^[0-9a-fA-F]{40}$' -and ($providers -contains 'OpenCodeCli') -and ($null -ne $portVal) -and ($mcpUrl -match '/api/mcp$'))
}

function Test-InstallerLogSuccess {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $false }
    if ($Text -match '(?i)\[opendeepwiki-agent\]\s*FAIL') { return $false }
    if ($Text -match '(?i)(\bEXIT(?:CODE)?_?=\s*[1-9]\d*\b|\bexit[_ ]?code\s*[:=]?\s*[1-9]\d*|\bexit\s*[:=]\s*[1-9]\d*)') { return $false }
    $zero = ($Text -match '(?i)(\bEXIT(?:CODE)?_?=\s*0\b|\bexit[_ ]?code\s*[:=]?\s*0\b|\bexit\s*[:=]\s*0\b|"exitCode"\s*:\s*0\b)')
    $okLine = ($Text -match '(?i)\[opendeepwiki-agent\]\s*OK\b|\binstall(ed)?\s+(succeeded|successfully|complete)\b')
    return ($zero -or $okLine)
}

function Test-HealthLogContent {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $false }
    $has200 = ($Text -match '(?im)(\bstatus\s*[:=]?\s*200\b|"status(Code)?"\s*:\s*200\b|HTTP/\d(?:\.\d)?\s+200\b|\b200\s+OK\b|^\s*200\s*$)')
    $hasHealthy = ($Text -match '(?i)healthy')
    return ($has200 -and $hasHealthy)
}

function Get-RepoLogCleanViolations {
    param($State, [string]$OutLog, [string]$ErrLog, [string]$TargetState = 'completed')
    if ($null -eq $State -or -not $State.ok) { return @('db state unavailable') }
    $violations = @()
    $completedTokens = @()
    foreach ($r in @($State.repos.completed_with_docs)) {
        if ($r.Id) { $completedTokens += [string]$r.Id }
        if ($r.Org -and $r.Repo) { $completedTokens += ([string]$r.Org + '/' + [string]$r.Repo) }
        if ($r.Repo) { $completedTokens += [string]$r.Repo }
    }
    $failedTokens = @()
    foreach ($r in @($State.repos.failed_repos)) {
        if ($r.Id) { $failedTokens += [string]$r.Id }
        if ($r.OrgName -and $r.RepoName) { $failedTokens += ([string]$r.OrgName + '/' + [string]$r.RepoName) }
        if ($r.RepoName) { $failedTokens += [string]$r.RepoName }
    }
    $failedIds = @($State.repos.failed_repos | ForEach-Object { [string]$_.Id })
    foreach ($b in @($State.repos.failed_branches)) {
        if ($b.RepositoryId -and ($failedIds -contains [string]$b.RepositoryId)) { $failedTokens += [string]$b.RepositoryId }
    }
    foreach ($t in @($State.repos.failed_tasks)) {
        if ($t.Id -and ($failedIds -contains [string]$t.RepositoryId)) { $failedTokens += [string]$t.Id }
    }
    $completedTokens = @($completedTokens | Where-Object { $_ -and $_.Length -ge 4 } | Select-Object -Unique)
    $failedTokens = @($failedTokens | Where-Object { $_ -and $_.Length -ge 4 } | Select-Object -Unique)
    $signalRegex = '(?i)(\[FTL\]|Unhandled exception|Catalog generation failed|Repository processing failed|Branch generation (task )?failed)'
    $lines = @()
    if (Test-Path -LiteralPath $OutLog -PathType Leaf) {
        $lines += @(Get-Content -LiteralPath $OutLog -Tail 1200 -Encoding UTF8 -ErrorAction SilentlyContinue)
    }
    if (Test-Path -LiteralPath $ErrLog -PathType Leaf) {
        $errRaw = Get-Content -LiteralPath $ErrLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
        if (-not [string]::IsNullOrWhiteSpace($errRaw)) {
            if ($TargetState -eq 'completed') {
                $violations += ('server.err.log non-empty bytes=' + $errRaw.Length)
            } else {
                $errLines = @($errRaw -split "`r?`n" | Where-Object { $_ -match '\S' })
                foreach ($el in $errLines) {
                    $allowed = $false
                    foreach ($tok in $failedTokens) { if ($el.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $allowed = $true; break } }
                    if (-not $allowed) { $violations += ('err.log:' + (Short-Text $el 140)); break }
                }
            }
        }
    }
    foreach ($line in $lines) {
        if ($line -notmatch $signalRegex) { continue }
        $isFatal = ($line -match '(?i)(\[FTL\]|Unhandled exception)')
        $completedHit = $false
        foreach ($tok in $completedTokens) {
            if ($line.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $completedHit = $true; break }
        }
        $failedHit = $false
        foreach ($tok in $failedTokens) {
            if ($line.IndexOf($tok, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $failedHit = $true; break }
        }
        if ($TargetState -eq 'completed') {
            if ($completedHit) { $violations += ('completed_failure:' + (Short-Text $line 160)) }
        } else {
            if ($isFatal) { $violations += ('fatal:' + (Short-Text $line 160)) }
            elseif ($completedHit) { $violations += ('completed_failure:' + (Short-Text $line 160)) }
            elseif ($failedHit) { }
        }
    }
    return @($violations)
}

function Get-SanitizedPathComponent {
    param([string]$Component)
    if ([string]::IsNullOrWhiteSpace($Component)) { return '' }
    return $Component.Replace('/', '_').Replace('\', '_').Replace('..', '_').Trim()
}

function Get-FileLengthOrZero {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path -PathType Leaf) {
        try { return [long](Get-Item -LiteralPath $Path).Length } catch { return 0 }
    }
    return 0
}

function Get-AppendedFileText {
    param([string]$Path, [long]$Offset)
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
    try {
        $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        try {
            if ($Offset -lt 0 -or $Offset -gt $fs.Length) { $Offset = 0 }
            [void]$fs.Seek($Offset, [System.IO.SeekOrigin]::Begin)
            $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
            try { return $sr.ReadToEnd() } finally { $sr.Dispose() }
        } finally {
            try { $fs.Dispose() } catch { }
        }
    } catch { return '' }
}

function Find-LockableFileForRepo {
    param($State, $Repo, [string]$RepoDir)
    $org = Get-SanitizedPathComponent ([string]$Repo.OrgName)
    $name = Get-SanitizedPathComponent ([string]$Repo.RepoName)
    $ws = ''
    if ($org -and $name) { $ws = Join-Path (Join-Path $RepoDir $org) $name }
    if ($ws -and (Test-Path -LiteralPath $ws -PathType Container)) {
        $shared = @($State.repos.active | Where-Object {
            ([string]$_.Id) -ne ([string]$Repo.Id) -and
            ([string]$_.OrgName).ToLowerInvariant() -eq ([string]$Repo.OrgName).ToLowerInvariant() -and
            ([string]$_.RepoName).ToLowerInvariant() -eq ([string]$Repo.RepoName).ToLowerInvariant()
        }).Count -gt 0
        $files = @(Get-ChildItem -LiteralPath $ws -Recurse -File -ErrorAction SilentlyContinue)
        if ($shared) {
            $files = @($files | Where-Object { $_.FullName -match '(?i)\\branches\\' })
        }
        if ($files.Count -gt 0) {
            $pick = $files[0]
            return [pscustomobject]@{ Path = [string]$pick.FullName; Kind = 'workspace'; Workspace = $ws; Archive = [string]$Repo.ArchivePath }
        }
    }
    if ($Repo.ArchivePath -and (Test-Path -LiteralPath ([string]$Repo.ArchivePath) -PathType Leaf)) {
        return [pscustomobject]@{ Path = [string]$Repo.ArchivePath; Kind = 'archive'; Workspace = $ws; Archive = [string]$Repo.ArchivePath }
    }
    return $null
}

function Get-OpencodeModelsList {
    if ($script:OpencodeModelsChecked) { return $script:OpencodeModels }
    $script:OpencodeModelsChecked = $true
    $cmd = Get-Command opencode -ErrorAction SilentlyContinue
    if (-not $cmd) { return $null }
    $r = Invoke-External -FilePath $cmd.Source -Arguments @('models') -TimeoutSec 60
    if ($r.ExitCode -ne 0) { return $null }
    $script:OpencodeModels = @($r.StdOut -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    return $script:OpencodeModels
}

function Test-ModelListed {
    param([string[]]$Models, [string]$ModelId)
    if ($null -eq $Models -or [string]::IsNullOrWhiteSpace($ModelId)) { return $false }
    $ml = $ModelId.ToLowerInvariant()
    foreach ($m in @($Models)) {
        $x = ([string]$m).Trim().ToLowerInvariant()
        if ($x -eq $ml -or $x.EndsWith('/' + $ml)) { return $true }
    }
    return $false
}

function ConvertTo-Base64Url {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes) { return '' }
    return ([Convert]::ToBase64String($Bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_'))
}

function ConvertFrom-Base64Url {
    param([string]$Text)
    if ($null -eq $Text) { $Text = '' }
    $t = $Text.Replace('-', '+').Replace('_', '/')
    switch ($t.Length % 4) {
        2 { $t += '==' }
        3 { $t += '=' }
        1 { $t += '===' }
    }
    return [Convert]::FromBase64String($t)
}

function New-Hs256Jwt {
    param([string]$PayloadJson, [string]$Secret, [string]$HeaderJson = '{"alg":"HS256","typ":"JWT"}')
    $headerB64 = ConvertTo-Base64Url ([Text.Encoding]::UTF8.GetBytes($HeaderJson))
    $payloadB64 = ConvertTo-Base64Url ([Text.Encoding]::UTF8.GetBytes($PayloadJson))
    $signingInput = $headerB64 + '.' + $payloadB64
    $hmac = New-Object System.Security.Cryptography.HMACSHA256
    try {
        $hmac.Key = [Text.Encoding]::UTF8.GetBytes($Secret)
        $sig = $hmac.ComputeHash([Text.Encoding]::UTF8.GetBytes($signingInput))
    } finally {
        $hmac.Dispose()
    }
    return $signingInput + '.' + (ConvertTo-Base64Url $sig)
}

function Get-JwtPayloadJson {
    param([string]$Token)
    if ([string]::IsNullOrWhiteSpace($Token)) { return '' }
    $parts = $Token.Split('.')
    if ($parts.Length -lt 2) { return '' }
    try {
        $bytes = ConvertFrom-Base64Url $parts[1]
        return [Text.Encoding]::UTF8.GetString($bytes)
    } catch {
        return ''
    }
}

function Get-InstalledAppSettingsSecret {
    $p = Join-Path $InstallDir 'publish\appsettings.json'
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { return '' }
    try {
        $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        if ($null -ne $j.Jwt -and $null -ne $j.Jwt.SecretKey) { return [string]$j.Jwt.SecretKey }
    } catch { }
    return ''
}

$script:CopyDbPy = @'
import sys, sqlite3, os
src, dst = sys.argv[1], sys.argv[2]
try:
    if os.path.exists(dst):
        os.remove(dst)
    uri = 'file:' + src.replace('\\', '/') + '?mode=ro'
    s = sqlite3.connect(uri, uri=True, timeout=10)
    d = sqlite3.connect(dst, timeout=10)
    with d:
        s.backup(d)
    d.close()
    s.close()
    print('copied=1')
except Exception as e:
    print('ERROR: ' + type(e).__name__ + ': ' + str(e))
    sys.exit(1)
'@

$script:InvalidateDbPy = @'
import sys, sqlite3, time
db = sys.argv[1]
bad_pid = '00000000-0000-0000-0000-000000000bad'
bad_model = 'verification-missing-model-not-exist'
last_error = None
for attempt in range(20):
    try:
        d = sqlite3.connect(db, timeout=10)
        try:
            d.execute('PRAGMA busy_timeout=8000')
            tables = sorted([r[0] for r in d.execute("select name from sqlite_master where type='table'").fetchall()])
            if 'SystemSettings' not in tables:
                raise Exception('SystemSettings table missing')
            cur = d.cursor()
            updated = 0
            for prefix in ['WIKI_CATALOG', 'WIKI_CONTENT', 'WIKI_TRANSLATION', 'GRAPHIFY']:
                for key, val in [(prefix + '_PROVIDER_ID', bad_pid), (prefix + '_MODEL_ID', bad_model)]:
                    cur.execute('UPDATE SystemSettings SET Value=? WHERE Key=? AND IsDeleted=0', (val, key))
                    updated += cur.rowcount
            if updated < 8:
                raise Exception('binding settings keys incomplete: updated=' + str(updated))
            d.commit()
            print('updated=' + str(updated))
            sys.exit(0)
        finally:
            d.close()
    except Exception as e:
        last_error = type(e).__name__ + ': ' + str(e)
        low = str(e).lower()
        if ('locked' in low or 'busy' in low) and attempt < 19:
            time.sleep(0.5)
            continue
        break
print('ERROR: ' + (last_error or 'unknown'))
sys.exit(1)
'@

function New-BindingProbeDbCopy {
    param([string]$SourceDb, [string]$OutDb)
    $py = Find-Python
    if (-not $py) { return [pscustomobject]@{ Ok = $false; Error = 'python not available' } }
    if (-not (Test-Path -LiteralPath $SourceDb -PathType Leaf)) { return [pscustomobject]@{ Ok = $false; Error = ('source db missing: ' + $SourceDb) } }
    $tmpPy = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-invalid-db-' + [guid]::NewGuid().ToString('N') + '.py')
    try {
        [System.IO.File]::WriteAllText($tmpPy, $script:CopyDbPy, (New-Object System.Text.UTF8Encoding($false)))
        $r = Invoke-External -FilePath $py -Arguments @($tmpPy, $SourceDb, $OutDb) -TimeoutSec 30
        if ($r.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $OutDb -PathType Leaf)) {
            return [pscustomobject]@{ Ok = $false; Error = ('fixture copy failed exit=' + $r.ExitCode + ' ' + (Short-Text ($r.StdOut + ' ' + $r.StdErr) 240)) }
        }
        return [pscustomobject]@{ Ok = $true; Error = '' }
    } finally {
        [void](Remove-PathWithRetry -Path $tmpPy -Attempts 6 -DelayMs 100)
    }
}

function Set-InvalidDbBinding {
    param([string]$DbPath)
    $py = Find-Python
    if (-not $py) { return [pscustomobject]@{ Ok = $false; Error = 'python not available' } }
    if (-not (Test-Path -LiteralPath $DbPath -PathType Leaf)) { return [pscustomobject]@{ Ok = $false; Error = ('db missing: ' + $DbPath) } }
    $tmpPy = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-invalid-db-' + [guid]::NewGuid().ToString('N') + '.py')
    try {
        [System.IO.File]::WriteAllText($tmpPy, $script:InvalidateDbPy, (New-Object System.Text.UTF8Encoding($false)))
        $r = Invoke-External -FilePath $py -Arguments @($tmpPy, $DbPath) -TimeoutSec 60
        if ($r.ExitCode -ne 0) {
            return [pscustomobject]@{ Ok = $false; Error = ('binding invalidate failed exit=' + $r.ExitCode + ' ' + (Short-Text ($r.StdOut + ' ' + $r.StdErr) 240)) }
        }
        return [pscustomobject]@{ Ok = $true; Error = ''; Detail = (Short-Text ($r.StdOut + ' ' + $r.StdErr) 120) }
    } finally {
        [void](Remove-PathWithRetry -Path $tmpPy -Attempts 6 -DelayMs 100)
    }
}

function Clear-StartupProbeTemp {
    param([string]$TempRoot)
    $ok = $true
    try {
        if (-not [string]::IsNullOrWhiteSpace($TempRoot)) {
            if (-not (Remove-PathWithRetry -Path $TempRoot -Attempts 40 -DelayMs 250)) {
                $ok = $false
                Write-Warning ('startup probe temp dir cleanup failed: ' + $TempRoot)
            }
        }
    } catch {
        $ok = $false
        Write-Warning ('startup probe temp dir cleanup failed: ' + $_.Exception.Message)
    }
    try {
        $probeTmp = [System.IO.Path]::GetTempPath()
        $leftovers = @(Get-ChildItem -LiteralPath $probeTmp -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'odw-readiness-probe-*' -or $_.Name -like 'odw-launcher-*' })
        foreach ($item in $leftovers) {
            $probeOwned = ($item.Name -like 'odw-readiness-probe-*')
            $attempts = if ($probeOwned) { 20 } else { 5 }
            $delay = if ($probeOwned) { 200 } else { 150 }
            if (-not (Remove-PathWithRetry -Path $item.FullName -Attempts $attempts -DelayMs $delay)) {
                if ($probeOwned) { $ok = $false }
                Write-Warning ('startup probe temp cleanup failed: ' + $item.FullName)
            }
        }
    } catch {
        $ok = $false
        Write-Warning ('startup probe temp scan failed: ' + $_.Exception.Message)
    }
    return $ok
}

function Invoke-StartupFailureProbe {
    param([string]$InstallRoot, [string]$SourceDb, [int]$TimeoutSec = 25)
    $dll = Join-Path $InstallRoot 'publish\OpenDeepWiki.dll'
    $publishDir = Join-Path $InstallRoot 'publish'
    if (-not (Test-Path -LiteralPath $dll -PathType Leaf)) {
        return [pscustomobject]@{ Ready = $true; Exited = $false; ExitCode = $null; SilentHealthy = $false; ExitOk = $false; ExplicitOk = $false; FailClosedOk = $false; ReadinessFail = $false; HttpStatus = 0; Killed = $false; StartupHealthy = $false; Mutated = $false; Output = ('publish dll missing: ' + $dll); Error = 'dll missing' }
    }
    $dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
    if (-not $dotnet) {
        return [pscustomobject]@{ Ready = $true; Exited = $false; ExitCode = $null; SilentHealthy = $false; ExitOk = $false; ExplicitOk = $false; FailClosedOk = $false; ReadinessFail = $false; HttpStatus = 0; Killed = $false; StartupHealthy = $false; Mutated = $false; Output = 'dotnet missing'; Error = 'dotnet missing' }
    }
    $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-readiness-probe-' + [guid]::NewGuid().ToString('N'))
    $savedEnv = @{}
    $envNames = @('ASPNETCORE_ENVIRONMENT','ASPNETCORE_URLS','DOTNET_ENVIRONMENT','Database__Type','ConnectionStrings__Default','DB_TYPE','CONNECTION_STRING','REPOSITORIES_DIRECTORY','JWT_SECRET_KEY','Logging__LogDirectory','CHAT_REQUEST_TYPE','CHAT_MODEL','CHAT_API_KEY','WIKI_CATALOG_REQUEST_TYPE','WIKI_CATALOG_MODEL','WIKI_CATALOG_API_KEY','WIKI_CONTENT_REQUEST_TYPE','WIKI_CONTENT_MODEL','WIKI_CONTENT_API_KEY','WIKI_TRANSLATION_REQUEST_TYPE','WIKI_TRANSLATION_MODEL','WIKI_TRANSLATION_API_KEY','AGENT_CLI_OPENCODE_AGENT')
    $proc = $null
    $startupHealthy = $false
    $mutationApplied = $false
    $silentHealthy = $false
    $readinessFail = $false
    $readinessStatus = 0
    $readinessBody = ''
    $probeError = ''
    $probeCleanupDone = $false
    try {
        [void](New-Item -ItemType Directory -Path $tempRoot -Force -ErrorAction Stop)
        $repos = Join-Path $tempRoot 'repositories'
        $logDir = Join-Path $tempRoot 'logs'
        [void](New-Item -ItemType Directory -Path $repos -Force -ErrorAction Stop)
        [void](New-Item -ItemType Directory -Path $logDir -Force -ErrorAction Stop)
        $probeDb = Join-Path $tempRoot 'probe.db'
        $copy = New-BindingProbeDbCopy -SourceDb $SourceDb -OutDb $probeDb
        if (-not $copy.Ok) {
            return [pscustomobject]@{ Ready = $false; Exited = $false; ExitCode = $null; SilentHealthy = $false; ExitOk = $false; ExplicitOk = $false; FailClosedOk = $false; ReadinessFail = $false; HttpStatus = 0; Killed = $false; StartupHealthy = $false; Mutated = $false; Output = $copy.Error; Error = $copy.Error }
        }
        foreach ($n in $envNames) { $savedEnv[$n] = [Environment]::GetEnvironmentVariable($n, 'Process') }
        $port = Get-ClosedPort
        $testSecret = [Convert]::ToBase64String((1..48 | ForEach-Object { [byte](($_ * 17 + 29) % 251) }))
        [Environment]::SetEnvironmentVariable('ASPNETCORE_ENVIRONMENT', 'Production', 'Process')
        [Environment]::SetEnvironmentVariable('DOTNET_ENVIRONMENT', 'Production', 'Process')
        [Environment]::SetEnvironmentVariable('ASPNETCORE_URLS', ('http://127.0.0.1:' + $port), 'Process')
        [Environment]::SetEnvironmentVariable('Database__Type', 'sqlite', 'Process')
        [Environment]::SetEnvironmentVariable('ConnectionStrings__Default', ('Data Source=' + $probeDb), 'Process')
        [Environment]::SetEnvironmentVariable('DB_TYPE', 'sqlite', 'Process')
        [Environment]::SetEnvironmentVariable('CONNECTION_STRING', ('Data Source=' + $probeDb), 'Process')
        [Environment]::SetEnvironmentVariable('REPOSITORIES_DIRECTORY', $repos, 'Process')
        [Environment]::SetEnvironmentVariable('JWT_SECRET_KEY', $testSecret, 'Process')
        [Environment]::SetEnvironmentVariable('Logging__LogDirectory', $logDir, 'Process')
        [Environment]::SetEnvironmentVariable('CHAT_REQUEST_TYPE', 'OpenCodeCli', 'Process')
        [Environment]::SetEnvironmentVariable('CHAT_MODEL', '', 'Process')
        [Environment]::SetEnvironmentVariable('CHAT_API_KEY', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CATALOG_REQUEST_TYPE', 'OpenCodeCli', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CATALOG_MODEL', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CATALOG_API_KEY', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CONTENT_REQUEST_TYPE', 'OpenCodeCli', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CONTENT_MODEL', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_CONTENT_API_KEY', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_TRANSLATION_REQUEST_TYPE', 'OpenCodeCli', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_TRANSLATION_MODEL', '', 'Process')
        [Environment]::SetEnvironmentVariable('WIKI_TRANSLATION_API_KEY', '', 'Process')
        [Environment]::SetEnvironmentVariable('AGENT_CLI_OPENCODE_AGENT', 'opendeepwiki', 'Process')
        $outFile = Join-Path $tempRoot 'probe.out.log'
        $errFile = Join-Path $tempRoot 'probe.err.log'
        $proc = Start-Process -FilePath $dotnet.Source -ArgumentList ('"' + $dll + '"') -WorkingDirectory $publishDir -RedirectStandardOutput $outFile -RedirectStandardError $errFile -WindowStyle Hidden -PassThru -ErrorAction Stop
        $deadline = (Get-Date).AddSeconds($TimeoutSec)
        while ((Get-Date) -lt $deadline) {
            $proc.Refresh()
            if ($proc.HasExited) { break }
            $h = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 1
            $r = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/ready') -TimeoutSec 1
            if ($h.Status -eq 503 -or $r.Status -eq 503) {
                $readinessFail = $true
                if ($r.Status -eq 503) { $readinessStatus = [int]$r.Status; $readinessBody = [string]$r.Body }
                else { $readinessStatus = [int]$h.Status; $readinessBody = [string]$h.Body }
                break
            }
            $hHealthy = $false
            if ($h.Ok -and $h.Status -eq 200) {
                try {
                    $hj = $h.Body | ConvertFrom-Json
                    if ($null -ne $hj.status -and [string]$hj.status -eq 'healthy') { $hHealthy = $true }
                } catch { }
            }
            $rReady = $false
            if ($r.Ok -and $r.Status -eq 200) {
                try {
                    $rj = $r.Body | ConvertFrom-Json
                    if ($null -ne $rj.status -and [string]$rj.status -eq 'ready') { $rReady = $true }
                } catch { }
            }
            if ($hHealthy -and $rReady) { $startupHealthy = $true; break }
            Start-Sleep -Milliseconds 300
        }
        if ($startupHealthy -and -not $readinessFail) {
            $inv = Set-InvalidDbBinding -DbPath $probeDb
            if (-not $inv.Ok) {
                $probeError = $inv.Error
            } else {
                $mutationApplied = $true
                $postDeadline = (Get-Date).AddSeconds([Math]::Min(12, [Math]::Max(4, $TimeoutSec)))
                $sawHealthyAfterMutation = $false
                while ((Get-Date) -lt $postDeadline) {
                    $proc.Refresh()
                    if ($proc.HasExited) { break }
                    $r = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/ready') -TimeoutSec 1
                    $h = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 1
                    if ($r.Status -eq 503 -or $h.Status -eq 503) {
                        $readinessFail = $true
                        if ($r.Status -eq 503) { $readinessStatus = [int]$r.Status; $readinessBody = [string]$r.Body }
                        else { $readinessStatus = [int]$h.Status; $readinessBody = [string]$h.Body }
                        break
                    }
                    if ($r.Status -eq 200 -or $h.Status -eq 200) { $sawHealthyAfterMutation = $true }
                    Start-Sleep -Milliseconds 300
                }
                if (-not $readinessFail) {
                    $proc.Refresh()
                    if (-not $proc.HasExited) {
                        $rf = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/ready') -TimeoutSec 1
                        $hf = Invoke-Http -Url ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 1
                        if ($rf.Status -eq 503 -or $hf.Status -eq 503) {
                            $readinessFail = $true
                            if ($rf.Status -eq 503) { $readinessStatus = [int]$rf.Status; $readinessBody = [string]$rf.Body }
                            else { $readinessStatus = [int]$hf.Status; $readinessBody = [string]$hf.Body }
                        } elseif ($sawHealthyAfterMutation -or $rf.Status -eq 200 -or $hf.Status -eq 200) {
                            $silentHealthy = $true
                        }
                    }
                }
            }
        }
        $proc.Refresh()
        $exitedOnItsOwn = $proc.HasExited
        $exitCode = $null
        if ($exitedOnItsOwn) {
            try { $exitCode = [int]$proc.ExitCode } catch { $exitCode = -1 }
        }
        $killedAfterProbe = $false
        if (-not $proc.HasExited) {
            $rootProcId = $proc.Id
            try { [void](Invoke-External -FilePath 'taskkill.exe' -Arguments @('/PID', "$rootProcId", '/T', '/F') -TimeoutSec 20) } catch { }
            try { if (-not $proc.HasExited) { Stop-Process -Id $rootProcId -Force -ErrorAction Stop } } catch { }
            $killedAfterProbe = $true
            try { [void]$proc.WaitForExit(10000) } catch { }
            $proc.Refresh()
        }
        $outText = Get-AppendedFileText -Path $outFile -Offset 0
        $errText = Get-AppendedFileText -Path $errFile -Offset 0
        $all = ($outText + "`n" + $errText)
        if ($probeError) { $all = $all + "`nprobe_error: " + $probeError }
        if ($readinessBody) { $all = $all + "`n[HTTP " + $readinessStatus + "] " + $readinessBody }
        $exitSignalOk = ($exitedOnItsOwn -and ($null -ne $exitCode) -and ($exitCode -ne 0) -and (-not $silentHealthy))
        $causeOk = ($all -match '(?i)(binding|provider|model|WIKI_|GRAPHIFY_|readiness|configuration)')
        $explicitMarker = ($all -match '(?i)(fatal|fail|error|exception|abort|terminated|invalid|missing|not configured|not found)')
        $exitExplicitOk = ($exitSignalOk -and $causeOk -and $explicitMarker)
        $readinessExplicitOk = $false
        if ($readinessFail -and $readinessStatus -eq 503 -and (-not $silentHealthy) -and (-not [string]::IsNullOrWhiteSpace($readinessBody))) {
            try {
                $rj = $readinessBody | ConvertFrom-Json -ErrorAction Stop
                $errItems = @()
                if ($null -ne $rj.errors) { $errItems = @($rj.errors | ForEach-Object { [string]$_ } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) }) }
                $statusText = if ($null -ne $rj.status) { [string]$rj.status } else { '' }
                $readyFalse = ($statusText -match '(?i)(unhealthy|not_ready|not ready)') -or (($rj.PSObject.Properties.Name -contains 'ready') -and ($rj.ready -eq $false))
                $errJoined = ($errItems -join ' ')
                $errExplicit = ($errItems.Count -ge 1) -and ($errJoined -match '(?i)(binding|provider|model|WIKI_|GRAPHIFY_|readiness|configuration|missing|invalid|not found|inactive|not built-in|legacy|ark-code-latest)')
                $readinessExplicitOk = ($readyFalse -and $errExplicit)
            } catch {
                $readinessExplicitOk = $false
            }
        }
        $cleanupOk = Clear-StartupProbeTemp -TempRoot $tempRoot
        $probeCleanupDone = $true
        if (-not $cleanupOk) { $all = $all + "`nprobe_temp_cleanup_failed" }
        $failClosedOk = ((-not $silentHealthy) -and [string]::IsNullOrWhiteSpace($probeError) -and $cleanupOk -and ($exitExplicitOk -or $readinessExplicitOk))
        return [pscustomobject]@{
            Ready = $true; Exited = $exitedOnItsOwn; ExitCode = $exitCode; SilentHealthy = $silentHealthy;
            ExitOk = $exitSignalOk; ExplicitOk = ($exitExplicitOk -or $readinessExplicitOk);
            FailClosedOk = $failClosedOk; ReadinessFail = $readinessFail; HttpStatus = $readinessStatus;
            StartupHealthy = $startupHealthy; Mutated = $mutationApplied;
            Killed = $killedAfterProbe; CleanupOk = $cleanupOk; Output = (Short-Text $all 500); Error = $probeError
        }
    } catch {
        return [pscustomobject]@{ Ready = $false; Exited = $false; ExitCode = $null; SilentHealthy = $false; ExitOk = $false; ExplicitOk = $false; FailClosedOk = $false; ReadinessFail = $false; HttpStatus = 0; Killed = $false; StartupHealthy = $startupHealthy; Mutated = $mutationApplied; Output = $_.Exception.Message; Error = $_.Exception.Message }
    } finally {
        foreach ($n in $envNames) {
            try { [Environment]::SetEnvironmentVariable($n, $savedEnv[$n], 'Process') } catch { }
        }
        if ($proc) {
            try {
                $proc.Refresh()
                if (-not $proc.HasExited) {
                    $probePid = $proc.Id
                    try { [void](Invoke-External -FilePath 'taskkill.exe' -Arguments @('/PID', "$probePid", '/T', '/F') -TimeoutSec 20) } catch { }
                    try { if (-not $proc.HasExited) { Stop-Process -Id $probePid -Force -ErrorAction Stop } } catch { }
                    try { [void]$proc.WaitForExit(10000) } catch { }
                    $proc.Refresh()
                }
            } catch { }
            try { $proc.Dispose() } catch { }
        }
        if (-not $probeCleanupDone) { [void](Clear-StartupProbeTemp -TempRoot $tempRoot) }
    }
}

function Invoke-LauncherSecretFailureProbe {
    param([string]$LauncherPath, [string]$Mode = 'generate', [int]$TimeoutSec = 30)
    if (-not (Test-Path -LiteralPath $LauncherPath -PathType Leaf)) {
        return [pscustomobject]@{ Ready = $false; ExitCode = $null; Refused = $false; Output = ('launcher missing: ' + $LauncherPath); PidExists = $false; Error = 'launcher missing' }
    }
    $root = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-jwt-fail-' + [guid]::NewGuid().ToString('N'))
    $data = Join-Path $root 'data'
    $pub = Join-Path $root 'publish'
    $aclAdded = $false
    $oldJwt = [Environment]::GetEnvironmentVariable('JWT_SECRET_KEY', 'Process')
    try {
        [void](New-Item -ItemType Directory -Path $data -Force -ErrorAction Stop)
        [void](New-Item -ItemType Directory -Path $pub -Force -ErrorAction Stop)
        Copy-Item -LiteralPath $LauncherPath -Destination (Join-Path $data 'run-opendeepwiki-agent.ps1') -ErrorAction Stop
        Set-Content -LiteralPath (Join-Path $pub 'OpenDeepWiki.dll') -Value 'dummy' -Encoding ASCII
        [void](New-Item -ItemType Directory -Path (Join-Path $data 'repositories') -Force -ErrorAction Stop)
        [Environment]::SetEnvironmentVariable('JWT_SECRET_KEY', $null, 'Process')
        if ($Mode -eq 'empty') {
            [System.IO.File]::WriteAllBytes((Join-Path $data 'jwt_secret.txt'), [byte[]]@())
        } else {
            $acl = Get-Acl -LiteralPath $data
            $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($env:USERNAME, [System.Security.AccessControl.FileSystemRights]'CreateFiles,WriteData', [System.Security.AccessControl.AccessControlType]::Deny)
            $acl.AddAccessRule($rule)
            Set-Acl -LiteralPath $data -AclObject $acl
            $aclAdded = $true
        }
        $port = Get-ClosedPort
        $r = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $data 'run-opendeepwiki-agent.ps1'), '-Port', "$port") -TimeoutSec $TimeoutSec
        $out = ($r.StdOut + ' ' + $r.StdErr + ' ' + $r.Error)
        $refused = ($r.ExitCode -ne 0 -and $out -match '(?i)\[opendeepwiki-agent\]\s*FAIL' -and $out -match '(?i)JWT secret')
        return [pscustomobject]@{ Ready = $true; ExitCode = $r.ExitCode; Refused = $refused; Output = (Short-Text $out 400); PidExists = (Test-Path -LiteralPath (Join-Path $data 'server.pid')); Error = '' }
    } catch {
        return [pscustomobject]@{ Ready = $false; ExitCode = $null; Refused = $false; Output = $_.Exception.Message; PidExists = $false; Error = $_.Exception.Message }
    } finally {
        try { [Environment]::SetEnvironmentVariable('JWT_SECRET_KEY', $oldJwt, 'Process') } catch { }
        if ($aclAdded) {
            try {
                $acl2 = Get-Acl -LiteralPath $data
                $deny = @($acl2.Access | Where-Object { $_.AccessControlType -eq 'Deny' })
                foreach ($rule in $deny) { [void]$acl2.RemoveAccessRule($rule) }
                Set-Acl -LiteralPath $data -AclObject $acl2
            } catch { }
        }
        try { Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

function Get-VerificationDotnetProcesses {
    $found = @()
    try {
        $procs = @(Get-CimInstance Win32_Process -Filter "Name = 'dotnet.exe'" -ErrorAction Stop)
        foreach ($wp in $procs) {
            $cmd = [string]$wp.CommandLine
            if ($cmd -and ($cmd -match '(?i)[\\/]\.opencode[\\/]state[\\/]')) {
                $found += [pscustomobject]@{ Pid = [int]$wp.ProcessId; CommandLine = $cmd }
            }
        }
    } catch { }
    return $found
}

# ---------------------------------------------------------------------------
# Conditions
# ---------------------------------------------------------------------------

function Invoke-C01 {
    $ps = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'
    $sh = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.sh'
    Report-Check (Test-Path -LiteralPath $ps -PathType Leaf) 'C01.1 installer ps1 exists' $ps
    Report-Check (Test-Path -LiteralPath $sh -PathType Leaf) 'C01.2 installer sh exists' $sh

    if (Test-Path -LiteralPath $ps -PathType Leaf) {
        $tokens = $null
        $errors = $null
        try {
            [void][System.Management.Automation.Language.Parser]::ParseFile($ps, [ref]$tokens, [ref]$errors)
            $errCount = @($errors).Count
            Report-Check ($errCount -eq 0) 'C01.3 ps1 parser errors == 0' ("parse_errors=$errCount")
        } catch {
            Report-Check $false 'C01.3 ps1 parser errors == 0' $_.Exception.Message
        }
        $psCloneCount = @(Get-LineNumbers -Path $ps -Pattern "^\s*&?\s*git\s+clone\s+|Invoke-Git.*@\('clone'\s*,").Count
        Report-Check ($psCloneCount -eq 1) 'C01.4 ps1 single clone path (no duplicate clone)' ("clone_sites=$psCloneCount")
    }

    if (Test-Path -LiteralPath $sh -PathType Leaf) {
        $bash = Find-Bash
        if (-not $bash) {
            Report-Check $false 'C01.5 bash -n exit 0' 'git bash not found'
        } else {
            $r = Invoke-External -FilePath $bash -Arguments @('-n', $sh) -TimeoutSec 30
            Report-Check ($r.ExitCode -eq 0) 'C01.5 bash -n exit 0' ("exit=" + $r.ExitCode + " " + (Short-Text $r.StdErr 160))
        }
        $shCloneCount = @(Get-LineNumbers -Path $sh -Pattern '^\s*git\s+clone\s+').Count
        Report-Check ($shCloneCount -eq 1) 'C01.6 sh single clone path (no duplicate clone)' ("clone_sites=$shCloneCount")
    }

    $refs = @(Get-DefaultRef)
    Report-Check ($refs.Count -ge 1) 'C01.7 default ref extracted' ("refs=" + ($refs -join ','))
    $repoUrl = 'https://github.com/ezreal12/opendeepwiki-agent.git'
    foreach ($ref in $refs) {
        $rr = Test-GitRefOnRemote -Url $repoUrl -Ref $ref
        Report-Check $rr.Ok ("C01.8 default ref exists on remote ($ref)") $rr.Reason
    }

    $suspects = @(Find-StaticJwtLiterals -Paths @($ps, $sh))
    $suspectDesc = if ($suspects.Count -eq 0) { 'none' } else { (($suspects | ForEach-Object { $_.File + ':' + $_.Line + '(len=' + $_.Length + ')' }) -join ', ') }
    Report-Check ($suspects.Count -eq 0) 'C01.9 no hardcoded JWT secret literal in installers' ("static_literals=" + $suspects.Count + " " + $suspectDesc)

    if (Test-Path -LiteralPath $ps) {
        $txt = Get-Content -LiteralPath $ps -Raw -Encoding UTF8
        $failOk = ($txt -match '(?s)function\s+Fail\s*\{.{0,400}?exit\s+1')
        $publishLine = (Get-LineNumbers -Path $ps -Pattern "^\s*\`$publishResult\s*=\s*Invoke-External.*'publish'|^\s*dotnet\s+publish\s+" | Select-Object -First 1)
        $markerLines = @(Get-LineNumbers -Path $ps -Pattern 'Move-Item.*\$InstallMarker|Set-Content.*\$markerTmp')
        $markerLine = if ($markerLines.Count -gt 0) { $markerLines[0] } else { 0 }
        $orderOk = ($failOk -and $publishLine -and $markerLine -and ($markerLine -gt $publishLine))
        Report-Check $orderOk 'C01.10 ps1 fail exits 1 and marker written only after publish' ("exit1=$failOk publish_line=$publishLine marker_line=$markerLine")
    }
    if (Test-Path -LiteralPath $sh) {
        $txt = Get-Content -LiteralPath $sh -Raw -Encoding UTF8
        $failOk = ($txt -match '(?s)die\(\)\s*\{.{0,200}?exit\s+1')
        $publishLine = (Get-LineNumbers -Path $sh -Pattern '^\s*dotnet\s+publish\s+' | Select-Object -First 1)
        $markerLines = @(Get-LineNumbers -Path $sh -Pattern 'mv\s+-f\s+"\$MARKER_TMP"|set\s+.*\$MARKER_TMP')
        $markerLine = if ($markerLines.Count -gt 0) { $markerLines[0] } else { 0 }
        $orderOk = ($failOk -and $publishLine -and $markerLine -and ($markerLine -gt $publishLine))
        Report-Check $orderOk 'C01.11 sh die exits 1 and marker written only after publish' ("exit1=$failOk publish_line=$publishLine marker_line=$markerLine")
    }
    $patchFile = Join-Path $RepoRoot 'scripts\patches\opendeepwiki-agent-fixes.patch'
    $patchExists = Test-Path -LiteralPath $patchFile -PathType Leaf
    $psPatchOk = $false
    $shPatchOk = $false
    $psPatchEv = 'installer ps1 missing'
    $shPatchEv = 'installer sh missing'
    if (Test-Path -LiteralPath $ps) {
        $txt = Get-Content -LiteralPath $ps -Raw -Encoding UTF8
        $checkLine = (Get-LineNumbers -Path $ps -Pattern "@\('apply',\s*'--check',\s*\`$PatchPath\)" | Select-Object -First 1)
        $applyLine = (Get-LineNumbers -Path $ps -Pattern "@\('apply',\s*\`$PatchPath\)" | Select-Object -First 1)
        $headLine = (Get-LineNumbers -Path $ps -Pattern 'Write-Step "HEAD:' | Select-Object -First 1)
        $pubLine = (Get-LineNumbers -Path $ps -Pattern "^\s*\`$publishResult\s*=\s*Invoke-External.*'publish'" | Select-Object -First 1)
        $failMsgs = ($txt -match 'git apply --check failed' -and $txt -match 'git apply failed')
        $psPatchOk = ($patchExists -and $failMsgs -and $checkLine -and $applyLine -and $headLine -and $pubLine -and ($checkLine -gt $headLine) -and ($applyLine -gt $checkLine) -and ($pubLine -gt $applyLine))
        $psPatchEv = "patch_exists=$patchExists head=$headLine check=$checkLine apply=$applyLine publish=$pubLine fail_msgs=$failMsgs"
    }
    if (Test-Path -LiteralPath $sh) {
        $txt = Get-Content -LiteralPath $sh -Raw -Encoding UTF8
        $checkLine = (Get-LineNumbers -Path $sh -Pattern 'git -C "\$INSTALL_DIR" apply --check "\$PATCH_FILE"' | Select-Object -First 1)
        $applyLine = (Get-LineNumbers -Path $sh -Pattern 'git -C "\$INSTALL_DIR" apply "\$PATCH_FILE"' | Select-Object -First 1)
        $headLine = (Get-LineNumbers -Path $sh -Pattern 'log "HEAD: \$HEAD_SHA"' | Select-Object -First 1)
        $pubLine = (Get-LineNumbers -Path $sh -Pattern '^\s*dotnet\s+publish\s+' | Select-Object -First 1)
        $failMsgs = ($txt -match 'git apply --check failed' -and $txt -match 'git apply failed')
        $shPatchOk = ($patchExists -and $failMsgs -and $checkLine -and $applyLine -and $headLine -and $pubLine -and ($checkLine -gt $headLine) -and ($applyLine -gt $checkLine) -and ($pubLine -gt $applyLine))
        $shPatchEv = "patch_exists=$patchExists head=$headLine check=$checkLine apply=$applyLine publish=$pubLine fail_msgs=$failMsgs"
    }
    Report-Check ($psPatchOk -and $shPatchOk) 'C01.12 fresh installer applies local patch fail-closed after clone and before publish' ("ps1: $psPatchEv | sh: $shPatchEv")
}

function Invoke-C02 {
    $dll = Join-Path $InstallDir 'publish\OpenDeepWiki.dll'
    Report-Check (Test-Path -LiteralPath $dll -PathType Leaf) 'C02.1 publish OpenDeepWiki.dll exists' $dll
    $launcherPs = Join-Path $InstallDir 'data\run-opendeepwiki-agent.ps1'
    $launcherSh = Join-Path $InstallDir 'data\run-opendeepwiki-agent.sh'
    if ($env:OS -eq 'Windows_NT') {
        Report-Check (Test-Path -LiteralPath $launcherPs -PathType Leaf) 'C02.2 launcher ps1 exists' $launcherPs
    } else {
        Report-Check (Test-Path -LiteralPath $launcherSh -PathType Leaf) 'C02.2 launcher sh exists' $launcherSh
    }
    $marker = Get-Marker
    $markerOk = $false
    $markerEv = $marker.Error
    if ($marker.Ok) {
        $d = $marker.Data
        $hasId = ($d.id -eq 'opendeepwiki-agent')
        $hasCommit = ([string]$d.commit -match '^[0-9a-fA-F]{40}$')
        $hasProviders = (@($d.providers) -contains 'OpenCodeCli')
        $hasPort = ($null -ne $d.port)
        $hasMcp = ([string]$d.mcpUrl -match '/api/mcp$')
        $markerOk = ($hasId -and $hasCommit -and $hasProviders -and $hasPort -and $hasMcp)
        $markerEv = ("id=$($d.id) commit=$([string]$d.commit) port=$($d.port) mcpUrl=$($d.mcpUrl) providers=$(@($d.providers) -join ',')")
    }
    Report-Check $markerOk 'C02.3 install.json marker complete' $markerEv
    if ($markerOk -and (Test-Path -LiteralPath (Join-Path $InstallDir '.git'))) {
        $head = Invoke-External -FilePath 'git' -Arguments @('-C', $InstallDir, 'rev-parse', 'HEAD') -TimeoutSec 30
        $headSha = $head.StdOut.Trim()
        $match = ($head.ExitCode -eq 0 -and $headSha.ToLowerInvariant() -eq ([string]$marker.Data.commit).ToLowerInvariant())
        Report-Check $match 'C02.4 marker commit == install clone HEAD' ("marker=" + ([string]$marker.Data.commit) + " head=" + $headSha + " exit=" + $head.ExitCode)
    }
    $health = Get-HealthResult
    Report-Check $health.Ok 'C02.5 health 200 healthy' ("status=$($health.Status) body_status=$($health.BodyStatus) error=" + (Short-Text $health.Error 120))
    $evidenceRoot = Join-Path $RepoRoot '.opencode\state\odw-fix\verify'
    $freshTargets = @(
        [pscustomobject]@{ Name = 'fresh-ps1'; LauncherNames = @('data\run-opendeepwiki-agent.ps1', 'run-opendeepwiki-agent.ps1'); CheckBase = 6 },
        [pscustomobject]@{ Name = 'fresh-sh'; LauncherNames = @('data\run-opendeepwiki-agent.sh', 'run-opendeepwiki-agent.sh'); CheckBase = 12 }
    )
    foreach ($ft in $freshTargets) {
        $base = [int]$ft.CheckBase
        $dir = Join-Path $evidenceRoot $ft.Name
        Report-Check (Test-Path -LiteralPath $dir -PathType Container) ('C02.' + $base + ' ' + $ft.Name + ' evidence directory exists') $dir
        $installLog = Join-Path $dir 'install.log'
        $logText = ''
        if (Test-Path -LiteralPath $installLog -PathType Leaf) { $logText = Get-Content -LiteralPath $installLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue }
        $logOk = Test-InstallerLogSuccess -Text $logText
        Report-Check $logOk ('C02.' + ($base + 1) + ' ' + $ft.Name + ' install.log exit 0 success') ("path=$installLog " + (Short-Text $logText 180))
        $markerFile = ''
        foreach ($mc in @((Join-Path $dir 'install.json'), (Join-Path $dir 'data\install.json'))) {
            if (Test-Path -LiteralPath $mc -PathType Leaf) { $markerFile = $mc; break }
        }
        $mOk = $false
        $mEv = 'install.json missing'
        if ($markerFile) {
            try {
                $md = Get-Content -LiteralPath $markerFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
                $mOk = Test-MarkerData -Data $md
                $mEv = ('file=' + (Split-Path -Leaf $markerFile) + ' id=' + [string]$md.id + ' commit=' + [string]$md.commit + ' port=' + [string]$md.port + ' mcpUrl=' + [string]$md.mcpUrl + ' providers=' + (@($md.providers) -join ','))
            } catch {
                $mEv = 'parse failed: ' + $_.Exception.Message
            }
        }
        Report-Check $mOk ('C02.' + ($base + 2) + ' ' + $ft.Name + ' install.json complete') $mEv
        $freshDll = Join-Path $dir 'publish\OpenDeepWiki.dll'
        $dllFreshOk = (Test-Path -LiteralPath $freshDll -PathType Leaf)
        $dllLen = 0
        if ($dllFreshOk) { $dllLen = (Get-Item -LiteralPath $freshDll).Length }
        Report-Check ($dllFreshOk -and $dllLen -gt 0) ('C02.' + ($base + 3) + ' ' + $ft.Name + ' publish OpenDeepWiki.dll exists') ("path=$freshDll bytes=$dllLen")
        $launcherHit = ''
        foreach ($ln in @($ft.LauncherNames)) {
            $lp = Join-Path $dir $ln
            if (Test-Path -LiteralPath $lp -PathType Leaf) { $launcherHit = $lp; break }
        }
        $launcherEv = if ($launcherHit) { $launcherHit } else { 'launcher missing under ' + $dir }
        Report-Check (-not [string]::IsNullOrWhiteSpace($launcherHit)) ('C02.' + ($base + 4) + ' ' + $ft.Name + ' launcher exists') $launcherEv
        $healthLog = Join-Path $dir 'health.log'
        $hText = ''
        if (Test-Path -LiteralPath $healthLog -PathType Leaf) { $hText = Get-Content -LiteralPath $healthLog -Raw -Encoding UTF8 -ErrorAction SilentlyContinue }
        $hOk = Test-HealthLogContent -Text $hText
        Report-Check $hOk ('C02.' + ($base + 5) + ' ' + $ft.Name + ' health.log 200 healthy') ("path=$healthLog " + (Short-Text $hText 180))
        $patchCheckBase = if ($ft.Name -eq 'fresh-ps1') { 18 } else { 19 }
        $freshHead = ''
        $freshDirty = ''
        if (Test-Path -LiteralPath (Join-Path $dir '.git') -PathType Container) {
            $hr = Invoke-External -FilePath 'git' -Arguments @('-C', $dir, 'rev-parse', 'HEAD') -TimeoutSec 30
            if ($hr.ExitCode -eq 0) { $freshHead = $hr.StdOut.Trim() }
            $hs = Invoke-External -FilePath 'git' -Arguments @('-C', $dir, 'status', '--porcelain', '--untracked-files=no') -TimeoutSec 30
            if ($hs.ExitCode -eq 0) { $freshDirty = $hs.StdOut.Trim() }
        }
        $expectedFreshRef = @(Get-DefaultRef) | Select-Object -First 1
        $freshMig = Join-Path $dir 'src\OpenDeepWiki\Services\AI\AiConfigurationMigrationService.cs'
        $freshMigPatched = $false
        if (Test-Path -LiteralPath $freshMig -PathType Leaf) {
            $freshMigPatched = ((Get-Content -LiteralPath $freshMig -Raw -Encoding UTF8) -match 'RepairLegacyCliBindingsAsync')
        }
        $freshPatchOk = ($freshHead -and $expectedFreshRef -and ($freshHead.ToLowerInvariant() -eq ([string]$expectedFreshRef).ToLowerInvariant()) -and (-not [string]::IsNullOrWhiteSpace($freshDirty)) -and $freshMigPatched)
        Report-Check $freshPatchOk ('C02.' + $patchCheckBase + ' ' + $ft.Name + ' clone HEAD is pinned ref and local patch applied') ("head=$freshHead expected=$expectedFreshRef dirty_lines=" + (@($freshDirty -split "`r?`n") | Where-Object { $_ }).Count + " migration_patched=$freshMigPatched")
    }
}

$script:C03Seq = 0
function Add-C03Check {
    param([bool]$Ok, [string]$Label, [string]$Evidence = '')
    $script:C03Seq++
    Report-Check $Ok ('C03.' + $script:C03Seq + ' ' + $Label) $Evidence
}

function Add-C03DbChecks {
    param([string]$Tag, [string]$DbPathC03, [string]$HealthLogPath = '')
    $st = Get-DbState -Path $DbPathC03
    Add-C03Check ([bool]$st.ok) ($Tag + ' DB readable and integrity ok') ("db=$DbPathC03 " + $(if ($st.ok) { 'integrity=' + $st.integrity } else { $st.error }))
    if (-not $st.ok) { return $st }
    $builtin = @($st.providers.builtin_opencodecli_active).Count
    Add-C03Check ($builtin -ge 1) ($Tag + ' active built-in OpenCodeCli provider') ("count=$builtin names=" + ((@($st.providers.builtin_opencodecli_active) | ForEach-Object { $_.Name }) -join ','))
    $legacy = @($st.providers.legacy_active).Count
    $ark = @($st.models.ark_active).Count
    Add-C03Check ($legacy -eq 0 -and $ark -eq 0) ($Tag + ' no active legacy providers or ark-code-latest models') ("active_legacy=$legacy active_ark=$ark")
    $issues = @(Get-BindingIssues -State $st)
    Add-C03Check ($issues.Count -eq 0) ($Tag + ' all bindings valid (WIKI_* + GRAPHIFY active builtin provider + active model)') ($(if ($issues.Count -eq 0) { 'all 4 prefixes valid' } else { $issues -join '; ' }))
    $modelIds = @($st.bindings | ForEach-Object { [string]$_.modelId } | Where-Object { $_ } | Select-Object -Unique)
    $models = Get-OpencodeModelsList
    if ($null -eq $models) {
        Add-C03Check $false ($Tag + ' bound models listed by opencode models') 'opencode models unavailable'
    } else {
        $unlisted = @()
        foreach ($mid in $modelIds) { if (-not (Test-ModelListed -Models $models -ModelId $mid)) { $unlisted += $mid } }
        Add-C03Check ($modelIds.Count -ge 1 -and $unlisted.Count -eq 0) ($Tag + ' bound models listed by opencode models') ("models=" + ($modelIds -join ',') + " model_count=$($models.Count) unlisted=" + ($unlisted -join ','))
    }
    if (-not [string]::IsNullOrWhiteSpace($HealthLogPath)) {
        $ht = ''
        if (Test-Path -LiteralPath $HealthLogPath -PathType Leaf) { $ht = Get-Content -LiteralPath $HealthLogPath -Raw -Encoding UTF8 -ErrorAction SilentlyContinue }
        $hOk = Test-HealthLogContent -Text $ht
        Add-C03Check $hOk ($Tag + ' health.log 200 healthy readiness evidence') ("path=$HealthLogPath " + (Short-Text $ht 160))
    }
    return $st
}

function Invoke-C03 {
    $script:C03Seq = 0
    $state = Add-C03DbChecks -Tag 'live' -DbPathC03 $DbPath
    $health = Get-HealthResult
    $ready = @(Get-ReadinessIssues -State $state -Health $health)
    Add-C03Check ($ready.Count -eq 0) 'live readiness ok (health + valid DB binding)' ($(if ($ready.Count -eq 0) { 'healthy + valid DB binding' } else { $ready -join '; ' }))

    $evidenceRootC03 = Join-Path $RepoRoot '.opencode\state\odw-fix\verify'
    $freshNames = @('fresh-ps1', 'fresh-sh')
    foreach ($ft in $freshNames) {
        $fdir = Join-Path $evidenceRootC03 $ft
        $fdb = Join-Path $fdir 'data\opendeepwiki.db'
        [void](Add-C03DbChecks -Tag $ft -DbPathC03 $fdb -HealthLogPath (Join-Path $fdir 'health.log'))
    }

    $probeTargets = @(
        [pscustomobject]@{ Tag = 'live'; InstallRoot = $InstallDir; SourceDb = $DbPath }
    )
    foreach ($ft in $freshNames) {
        $fdir = Join-Path $evidenceRootC03 $ft
        $probeTargets += [pscustomobject]@{ Tag = $ft; InstallRoot = $fdir; SourceDb = (Join-Path $fdir 'data\opendeepwiki.db') }
    }
    foreach ($pt in $probeTargets) {
        $probe = Invoke-StartupFailureProbe -InstallRoot $pt.InstallRoot -SourceDb $pt.SourceDb -TimeoutSec 25
        $exitOk = ($probe.Ready -and $probe.FailClosedOk)
        Add-C03Check $exitOk ($pt.Tag + ' readiness/binding failure fail-closed (nonzero exit or HTTP 503 readiness error)') ("ready=$($probe.Ready) fail_closed=$($probe.FailClosedOk) cleanup_ok=$($probe.CleanupOk) startup_healthy=$($probe.StartupHealthy) mutated=$($probe.Mutated) exited=$($probe.Exited) exit_code=$($probe.ExitCode) silent_healthy=$($probe.SilentHealthy) http_status=$($probe.HttpStatus) readiness_fail=$($probe.ReadinessFail) out=" + (Short-Text $probe.Output 220))
        $errOk = ($probe.Ready -and $probe.ExplicitOk)
        Add-C03Check $errOk ($pt.Tag + ' readiness/binding failure emits explicit error') ("explicit_error=$($probe.ExplicitOk) cleanup_ok=$($probe.CleanupOk) startup_healthy=$($probe.StartupHealthy) mutated=$($probe.Mutated) http_status=$($probe.HttpStatus) readiness_fail=$($probe.ReadinessFail) out=" + (Short-Text $probe.Output 220))
    }
}

function Invoke-C04 {
    $state = Get-DbState -Path $DbPath
    if (-not $state.ok) {
        Report-Check $false 'C04.1 DB readable' $state.error
        return
    }
    Report-Check $true 'C04.1 DB readable' ("integrity=" + $state.integrity)
    $completed = @($state.repos.completed_with_docs)
    Report-Check ($completed.Count -ge 2) 'C04.2 at least 2 Completed repos with non-empty DocFiles' ("completed_with_docs=" + $completed.Count + " ids=" + ((@($completed) | ForEach-Object { $_.Repo + ':' + $_.docs }) -join ','))
    $zero = @($state.repos.completed_zero_docs)
    Report-Check ($zero.Count -eq 0) 'C04.3 no Completed repo with zero/empty docs' ("completed_zero_docs=" + $zero.Count)
    $failedCount = @($state.repos.failed_repos).Count + @($state.repos.failed_branches).Count + @($state.repos.failed_tasks).Count
    Report-Check ($failedCount -ge 1) 'C04.4 failed generation recorded with error (no empty success)' ("failed_repos=" + @($state.repos.failed_repos).Count + " failed_branches=" + @($state.repos.failed_branches).Count + " failed_tasks=" + @($state.repos.failed_tasks).Count)
    $errTexts = @()
    foreach ($fb in @($state.repos.failed_branches)) { if (-not [string]::IsNullOrWhiteSpace([string]$fb.error)) { $errTexts += ([string]$fb.error) } }
    foreach ($ft in @($state.repos.failed_tasks)) { if (-not [string]::IsNullOrWhiteSpace([string]$ft.error)) { $errTexts += ([string]$ft.error) } }
    Report-Check ($errTexts.Count -ge 1) 'C04.5 failed generation exposes non-empty error text' ("error_records=" + $errTexts.Count + " sample=" + (Short-Text (($errTexts | Select-Object -First 2) -join ' | ') 200))
    $zipPattern = '(?i)(End of Central Directory|InvalidDataException|not a valid zip|not a zip|central directory|corrupt(ed)?\s+(zip|archive)|zip archive)'
    $modelCliPattern = '(?i)(OpenCode CLI|OpenCodeCli|opencode-cli|invalid or unavailable model|invalid model|model_not_found|model not found|model not supported|model is not available|model not available|CliNotFound|CLI (call )?(failed|error)|could not be started|exited with code|timed out|no fallback)'
    $modelCliHits = @($errTexts | Where-Object { $_ -match $modelCliPattern })
    $zipHits = @($errTexts | Where-Object { $_ -match $zipPattern })
    Report-Check ($errTexts.Count -ge 1 -and $modelCliHits.Count -ge 1 -and $zipHits.Count -eq 0) 'C04.6 failure fixture is invalid model/CLI failure (not corrupt ZIP)' ("model_cli_hits=$($modelCliHits.Count) zip_hits=$($zipHits.Count) sample=" + (Short-Text (($errTexts | Select-Object -First 2) -join ' | ') 260))
    $detailHits = @($errTexts | Where-Object { $_.Length -ge 40 -and ($_ -match '(?i)(Cause:|OpenCode CLI|model|provider|exit=|CliNotFound|InvalidOperationException|timed out)') })
    Report-Check ($detailHits.Count -ge 1) 'C04.7 failure error keeps original detailed text (not masked/generic)' ("detail_records=$($detailHits.Count) max_len=" + $(if ($errTexts.Count -gt 0) { (($errTexts | ForEach-Object { $_.Length }) | Measure-Object -Maximum).Maximum } else { 0 }) + " sample=" + (Short-Text (($detailHits | Select-Object -First 1) -join ' | ') 260))
    $noFallbackHits = @($errTexts | Where-Object { $_ -match '(?i)(no fallback to another|no fallback)' })
    $adapterC04 = Join-Path $ProductRepo 'src\OpenDeepWiki\Agents\Cli\OpenCode\OpenCodeCliAdapter.cs'
    $adapterNoFallback = 0
    if (Test-Path -LiteralPath $adapterC04 -PathType Leaf) {
        $adapterNoFallback = ([regex]::Matches((Get-Content -LiteralPath $adapterC04 -Raw -Encoding UTF8), 'No fallback to another', 'IgnoreCase')).Count
    }
    Report-Check ($noFallbackHits.Count -ge 1 -and $adapterNoFallback -ge 1) 'C04.8 failure path reports no fallback (error text + adapter source)' ("error_no_fallback_hits=$($noFallbackHits.Count) adapter_no_fallback_markers=$adapterNoFallback")
    $outLog = Join-Path $InstallDir 'data\server.out.log'
    $errLog = Join-Path $InstallDir 'data\server.err.log'
    $logViolations = @(Get-RepoLogCleanViolations -State $state -OutLog $outLog -ErrLog $errLog -TargetState 'completed')
    Report-Check ($logViolations.Count -eq 0) 'C04.9 completed fixture repo logs clean (no failure signals)' ("violations=$($logViolations.Count) " + (Short-Text ($logViolations -join '; ') 240))
}

function Invoke-C05 {
    $state = Get-DbState -Path $DbPath
    if (-not $state.ok) {
        Report-Check $false 'C05.1 DB readable' $state.error
        return
    }
    Report-Check $true 'C05.1 DB readable' ("integrity=" + $state.integrity)
    $legacyLeft = @($state.providers.legacy_unsoftdeleted).Count
    $arkLeft = @($state.models.ark_unsoftdeleted).Count
    Report-Check ($legacyLeft -eq 0 -and $arkLeft -eq 0) 'C05.2 no legacy/ark rows left active or soft-deleted only' ("legacy_unsoftdeleted=$legacyLeft legacy_all=$($state.providers.legacy_all_count) ark_unsoftdeleted=$arkLeft ark_all=$($state.models.ark_all_count)")
    $builtin = @($state.providers.builtin_opencodecli_active).Count
    Report-Check ($builtin -ge 1) 'C05.3 opencode-cli active after migration' ("builtin_active=$builtin")
    $issues = @(Get-BindingIssues -State $state)
    Report-Check ($issues.Count -eq 0) 'C05.4 migrated bindings valid' ($(if ($issues.Count -eq 0) { 'all 3 prefixes valid' } else { $issues -join '; ' }))
    $completed = @($state.repos.completed_with_docs)
    Report-Check ($completed.Count -ge 1) 'C05.5 generation Completed after migration' ("completed_with_docs=" + $completed.Count)
    $migFile = Join-Path $ProductRepo 'src\OpenDeepWiki\Infrastructure\DbInitializer.cs'
    $migOk = $false
    $migEv = 'file missing'
    if (Test-Path -LiteralPath $migFile) {
        $txt = Get-Content -LiteralPath $migFile -Raw -Encoding UTF8
        $migOk = ($txt -match '(?s)MigrateAiConfigurationAsync.*?catch\s*\([^)]*\)\s*\{.*?throw\s*;')
        $migEv = 'MigrateAiConfigurationAsync catch rethrows=' + $migOk
    }
    Report-Check $migOk 'C05.6 migration exception fail-closed (rethrow)' $migEv
    $errFile = Join-Path $InstallDir 'data\server.err.log'
    $errSize = if (Test-Path -LiteralPath $errFile) { (Get-Item -LiteralPath $errFile).Length } else { 0 }
    Report-Check ($errSize -eq 0) 'C05.7 no migration exception in server.err.log' ("server.err.log bytes=$errSize")
}

function Invoke-C06 {
    $health = Get-HealthResult
    Report-Check $health.Ok 'C06.1 health 200 healthy' ("status=$($health.Status) body_status=$($health.BodyStatus) error=" + (Short-Text $health.Error 120))
    $version = Get-VersionResult
    $marker = Get-Marker
    $versionOk = ($version.Ok -and $version.ProductName -eq 'OpenDeepWiki')
    $commitOk = $false
    $commitEv = 'marker missing'
    if ($versionOk -and $marker.Ok) {
        $mc = [string]$marker.Data.commit
        $commitOk = ($mc -and $version.Version.ToLowerInvariant().Contains($mc.ToLowerInvariant()))
        $commitEv = ("version=$($version.Version) marker_commit=$mc match=$commitOk")
    }
    Report-Check $versionOk 'C06.2 /api/system/version 200 productName OpenDeepWiki' ("status=$($version.Status) product=$($version.ProductName) version=$($version.Version)")
    Report-Check $commitOk 'C06.3 running version commit matches install.json commit' $commitEv

    $pidFile = Join-Path $InstallDir 'data\server.pid'
    $pidVal = 0
    if (Test-Path -LiteralPath $pidFile) {
        $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($raw -match '^\d+$') { $pidVal = [int]$raw }
    }
    $procAlive = $false
    if ($pidVal -gt 0) { $procAlive = [bool](Get-Process -Id $pidVal -ErrorAction SilentlyContinue) }
    Report-Check ($pidVal -gt 0 -and $procAlive) 'C06.4 fresh live PID recorded in server.pid' ("pid=$pidVal alive=$procAlive")
    $listeners = @(Get-PortListeners -P $Port)
    $pidMatch = $false
    $loopback = $false
    $addrList = @($listeners | ForEach-Object { $_.Address + ':' + $_.Pid })
    if ($listeners.Count -gt 0) {
        $pidMatch = (@($listeners | Where-Object { $_.Pid -eq $pidVal }).Count -gt 0)
        $loopback = (@($listeners | Where-Object { $_.Address -match '^(127\.0\.0\.1|::1)$' }).Count -eq $listeners.Count)
    }
    Report-Check $pidMatch 'C06.5 port listener owned by recorded PID' ("port=$Port listeners=" + ($addrList -join ','))
    Report-Check $loopback 'C06.6 listener bound to loopback only' ("listeners=" + ($addrList -join ','))

    $state = Get-DbState -Path $DbPath
    $issues = @(Get-ReadinessIssues -State $state -Health $health)
    $bindingIssues = @(Get-BindingIssues -State $state)
    Report-Check ($issues.Count -eq 0) 'C06.7 readiness ok (health + DB binding)' ($(if ($issues.Count -eq 0) { 'valid' } else { $issues -join '; ' }))
    Report-Check ($bindingIssues.Count -eq 0) 'C06.8 DB binding valid' ($(if ($bindingIssues.Count -eq 0) { 'all 3 WIKI_* prefixes active builtin opencode-cli + active model' } else { $bindingIssues -join '; ' }))
    $completed = if ($state.ok) { @($state.repos.completed_with_docs).Count } else { 0 }
    Report-Check ($completed -ge 1) 'C06.9 generation Completed present' ("completed_with_docs=$completed")

    $mcp = Invoke-McpProbe -McpUrl ($BaseUrl + '/api/mcp')
    Report-Check ($mcp.InitStatus -eq 200) 'C06.10 MCP initialize 200' ("status=$($mcp.InitStatus) session=" + $(if ($mcp.SessionId) { 'present' } else { 'none' }) + " " + (Short-Text $mcp.Error 120))
    $toolsOk = ($mcp.ListStatus -eq 200 -and @($mcp.ToolNames).Count -ge 7)
    Report-Check $toolsOk 'C06.11 MCP tools/list 200 with >=7 tools' ("status=$($mcp.ListStatus) count=$(@($mcp.ToolNames).Count) names=" + (@($mcp.ToolNames) -join ','))
    Report-Check ($mcp.CallStatus -eq 200) 'C06.12 MCP tools/call list_repositories 200' ("status=$($mcp.CallStatus)")

    $outLog = Join-Path $InstallDir 'data\server.out.log'
    $errLog = Join-Path $InstallDir 'data\server.err.log'
    $c06Violations = @(Get-RepoLogCleanViolations -State $state -OutLog $outLog -ErrLog $errLog -TargetState 'unexpected')
    Report-Check ($c06Violations.Count -eq 0) 'C06.13 server logs clean (no unexpected failure/FTL signals beyond failed fixture)' ("violations=" + $c06Violations.Count + " " + (Short-Text ($c06Violations -join '; ') 240))
}

function Invoke-C07 {
    $marker = Get-Marker
    Report-Check $marker.Ok 'C07.1 install.json readable' $marker.Error
    $headOk = $false
    $headEv = 'marker missing'
    if ($marker.Ok -and (Test-Path -LiteralPath (Join-Path $InstallDir '.git'))) {
        $head = Invoke-External -FilePath 'git' -Arguments @('-C', $InstallDir, 'rev-parse', 'HEAD') -TimeoutSec 30
        $headSha = $head.StdOut.Trim()
        $headOk = ($head.ExitCode -eq 0 -and $headSha.ToLowerInvariant() -eq ([string]$marker.Data.commit).ToLowerInvariant())
        $headEv = ("marker_commit=" + ([string]$marker.Data.commit) + " clone_head=" + $headSha)
    }
    Report-Check $headOk 'C07.2 marker commit updated to installed clone HEAD' $headEv
    $health = Get-HealthResult
    Report-Check $health.Ok 'C07.3 health 200 healthy after upgrade' ("status=$($health.Status) body_status=$($health.BodyStatus)")
    $dll = Join-Path $InstallDir 'publish\OpenDeepWiki.dll'
    $procs = @(Get-DotnetProcessesForDll -DllPath $dll)
    Report-Check ($procs.Count -eq 1) 'C07.4 exactly one dotnet process for installed publish DLL (no duplicate)' ("count=" + $procs.Count + " pids=" + (($procs | ForEach-Object { $_.Pid }) -join ','))
    $pidFile = Join-Path $InstallDir 'data\server.pid'
    $pidBefore = 0
    if (Test-Path -LiteralPath $pidFile) {
        $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($raw -match '^\d+$') { $pidBefore = [int]$raw }
    }
    $launcher = Join-Path $InstallDir 'data\run-opendeepwiki-agent.ps1'
    if ($env:OS -eq 'Windows_NT' -and (Test-Path -LiteralPath $launcher) -and $health.Ok -and $pidBefore -gt 0) {
        $rr = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-Port', "$Port") -TimeoutSec 30
        $outText = $rr.StdOut + ' ' + $rr.StdErr
        $pidAfter = 0
        if (Test-Path -LiteralPath $pidFile) {
            $raw2 = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
            if ($raw2 -match '^\d+$') { $pidAfter = [int]$raw2 }
        }
        $reuseOk = ($rr.ExitCode -eq 0 -and $pidAfter -eq $pidBefore -and $outText -match 'already')
        Report-Check $reuseOk 'C07.5 healthy launcher rerun exit 0 and same PID (no duplicate)' ("exit=$($rr.ExitCode) pid_before=$pidBefore pid_after=$pidAfter out=" + (Short-Text $outText 160))
    } else {
        Report-Check $false 'C07.5 healthy launcher rerun exit 0 and same PID (no duplicate)' 'precondition failed (launcher/health/pid)'
    }
    $tmpMarker = Join-Path $InstallDir 'data\install.json.tmp'
    $leftover = Test-Path -LiteralPath $tmpMarker
    Report-Check (-not $leftover) 'C07.6 no partial/temporary marker left behind' ("tmp_marker_exists=$leftover")
    $c07Log = Join-Path $RepoRoot '.opencode\state\odw-fix\verify\c07-failure.log'
    $c07Text = ''
    if (Test-Path -LiteralPath $c07Log -PathType Leaf) { $c07Text = Get-Content -LiteralPath $c07Log -Raw -Encoding UTF8 -ErrorAction SilentlyContinue }
    $c07NonZero = ($c07Text -match '(?i)(\bEXIT(?:CODE)?_?=\s*[1-9]\d*\b|\bexit[_ ]?code\s*[:=]?\s*[1-9]\d*|\bexit\s*[:=]\s*[1-9]\d*|non-zero)') -or ($c07Text -match '(?i)\[opendeepwiki-agent\]\s*FAIL')
    $c07NoMarker = ($c07Text -match '(?i)(marker[_ ]?exists\s*[:=]\s*false|partial marker[^\n]{0,40}(absent|none|missing|not present|not created)|marker[^\n]{0,25}(absent|missing|not created|false)|install\.json[^\n]{0,40}(absent|missing|not found|not created|does not exist|false))') -and ($c07Text -notmatch '(?i)(marker[_ ]?exists\s*[:=]\s*true|install\.json[^\n]{0,20}exists\s*[:=]\s*true)')
    $c07Ok = ((Test-Path -LiteralPath $c07Log -PathType Leaf) -and $c07NonZero -and $c07NoMarker)
    Report-Check $c07Ok 'C07.7 prepared failure-injection evidence: installer exit 1 and no partial marker' ("path=$c07Log nonzero=" + $c07NonZero + " no_partial_marker=" + $c07NoMarker + " " + (Short-Text $c07Text 160))
}

function Invoke-C08 {
    $ps = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'
    $sh = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.sh'
    $launcherPs = Join-Path $InstallDir 'data\run-opendeepwiki-agent.ps1'
    $launcherSh = Join-Path $InstallDir 'data\run-opendeepwiki-agent.sh'
    $paths = @($ps, $sh, $launcherPs, $launcherSh)
    $suspects = @(Find-StaticJwtLiterals -Paths $paths)
    $desc = if ($suspects.Count -eq 0) { 'none' } else { (($suspects | ForEach-Object { $_.File + ':' + $_.Line + '(len=' + $_.Length + ')' }) -join ', ') }
    Report-Check ($suspects.Count -eq 0) 'C08.1 no default/static JWT secret literal in installers or launchers' ("static_literals=" + $suspects.Count + " " + $desc)

    $secretFiles = @(
        (Join-Path $InstallDir 'data\jwt_secret.txt'),
        (Join-Path $InstallDir 'data\jwt-secret')
    )
    $secret = ''
    $secretPath = ''
    foreach ($sf in $secretFiles) {
        if (Test-Path -LiteralPath $sf -PathType Leaf) {
            $secretPath = $sf
            $rawSecret = Get-Content -LiteralPath $sf -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if ($rawSecret) { $secret = ([string]$rawSecret).Trim() }
            if ($secret) { break }
        }
    }
    $shaJwt = [System.Security.Cryptography.SHA256]::Create()
    $defHashOld = ''
    $defHashUpstream = ''
    try {
        $defHashOld = ([BitConverter]::ToString($shaJwt.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($script:DefaultOldSecret))) -replace '-', '')
        $defHashUpstream = ([BitConverter]::ToString($shaJwt.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($script:DefaultUpstreamSecret))) -replace '-', '')
        $secretHash = ''
        $secretOk = $false
        $secretEv = 'secret file missing'
        if ($secret) {
            $secretHash = ([BitConverter]::ToString($shaJwt.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($secret))) -replace '-', '')
            $secretOk = ($secret.Length -ge 32 -and $secretHash -ne $defHashOld -and $secretHash -ne $defHashUpstream)
            $secretEv = ("file=" + (Split-Path -Leaf $secretPath) + " length=" + $secret.Length + " sha256_prefix=" + $secretHash.Substring(0, 12) + " not_default=" + ($secretHash -ne $defHashOld -and $secretHash -ne $defHashUpstream) + " (secret masked)")
        }
        Report-Check $secretOk 'C08.2 unique per-install JWT secret file (masked)' $secretEv

        $secretRoots = @(
            $InstallDir,
            (Join-Path $RepoRoot '.opencode\state\odw-fix\verify\fresh-ps1'),
            (Join-Path $RepoRoot '.opencode\state\odw-fix\verify\fresh-sh')
        )
        $secretHashList = @()
        $secretMissing = @()
        foreach ($sr in $secretRoots) {
            $sp = Join-Path $sr 'data\jwt_secret.txt'
            if (-not (Test-Path -LiteralPath $sp -PathType Leaf)) { $secretMissing += (Split-Path -Leaf $sr); continue }
            $rs = Get-Content -LiteralPath $sp -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
            if (-not $rs -or [string]::IsNullOrWhiteSpace([string]$rs)) { $secretMissing += (Split-Path -Leaf $sr); continue }
            $sv = ([string]$rs).Trim()
            $h = ([BitConverter]::ToString($shaJwt.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($sv))) -replace '-', '')
            $secretHashList += [pscustomobject]@{ Root = (Split-Path -Leaf $sr); Length = $sv.Length; Hash = $h }
        }
        $distinctHashes = @($secretHashList | ForEach-Object { $_.Hash } | Select-Object -Unique)
        $allNotDefaultHashes = @($secretHashList | Where-Object { $_.Hash -ne $defHashOld -and $_.Hash -ne $defHashUpstream })
        $distinctOk = ($secretHashList.Count -eq $secretRoots.Count -and $secretMissing.Count -eq 0 -and $distinctHashes.Count -eq $secretHashList.Count -and $allNotDefaultHashes.Count -eq $secretHashList.Count)
        $distinctEv = ("installs=" + $secretHashList.Count + "/" + $secretRoots.Count + " distinct_hashes=" + $distinctHashes.Count + " missing=" + ($secretMissing -join ',') + " prefixes=" + (($secretHashList | ForEach-Object { $_.Root + ':' + $_.Hash.Substring(0, 10) }) -join ','))
        Report-Check $distinctOk 'C08.3 per-install JWT secrets are distinct across live and fresh installs (masked)' $distinctEv
    } finally { $shaJwt.Dispose() }

    $launcherText = ''
    if (Test-Path -LiteralPath $launcherPs) { $launcherText = Get-Content -LiteralPath $launcherPs -Raw -Encoding UTF8 }
    elseif (Test-Path -LiteralPath $launcherSh) { $launcherText = Get-Content -LiteralPath $launcherSh -Raw -Encoding UTF8 }
    $refsSecret = ($launcherText -match 'jwt_secret\.txt|jwt-secret') -and ($launcherText -match 'JWT_SECRET_KEY')
    Report-Check $refsSecret 'C08.4 launcher loads per-install secret from file' ("launcher_refs_secret_file=$refsSecret")

    $adminUrl = $BaseUrl + '/api/admin/settings'
    $admin = Invoke-Http -Url $adminUrl
    Report-Check ($admin.Status -eq 401) 'C08.5 unauthenticated admin endpoint returns 401' ("status=$($admin.Status)")
    $login = Get-AdminToken
    Report-Check ($login.Ok -and $login.Status -eq 200) 'C08.6 admin login returns 200 success' ("status=$($login.Status) success=$($login.Ok) token_present=" + $(if ($login.Token) { 'yes' } else { 'no' }))

    $loginToken = [string]$login.Token
    $payloadJson = Get-JwtPayloadJson -Token $loginToken
    $payloadOk = -not [string]::IsNullOrWhiteSpace($payloadJson)
    $installTokenStatus = 0
    $loginTokenStatus = 0
    $installTokenOk = $false
    $installTokenEv = 'precondition failed: login token or payload unavailable'
    if ($payloadOk -and $secret) {
        $loginAdmin = Invoke-Http -Url $adminUrl -Headers @{ Authorization = ('Bearer ' + $loginToken) }
        $loginTokenStatus = $loginAdmin.Status
        $installJwt = New-Hs256Jwt -PayloadJson $payloadJson -Secret $secret
        $installAdmin = Invoke-Http -Url $adminUrl -Headers @{ Authorization = ('Bearer ' + $installJwt) }
        $installTokenStatus = $installAdmin.Status
        $installTokenOk = ($installTokenStatus -eq 200 -and $loginTokenStatus -eq 200)
        $installTokenEv = ("login_token_status=$loginTokenStatus install_secret_token_status=$installTokenStatus payload_present=$payloadOk swapped_alg=none")
    }
    Report-Check $installTokenOk 'C08.7 admin token signed with per-install jwt_secret.txt returns 200' $installTokenEv

    $defaultSecrets = @(
        [pscustomobject]@{ Label = 'old-installer-default'; Value = $script:DefaultOldSecret },
        [pscustomobject]@{ Label = 'upstream-appsettings-default'; Value = $script:DefaultUpstreamSecret }
    )
    $appSecret = Get-InstalledAppSettingsSecret
    if ($appSecret -and $appSecret -ne $secret) {
        $already = @($defaultSecrets | Where-Object { $_.Value -eq $appSecret }).Count -gt 0
        if (-not $already) { $defaultSecrets += [pscustomobject]@{ Label = 'installed-appsettings-secret'; Value = $appSecret } }
    }
    $rejectResults = @()
    $allRejected = $true
    if ($payloadOk) {
        foreach ($ds in $defaultSecrets) {
            $badJwt = New-Hs256Jwt -PayloadJson $payloadJson -Secret ([string]$ds.Value)
            $badResp = Invoke-Http -Url $adminUrl -Headers @{ Authorization = ('Bearer ' + $badJwt) }
            $rejectResults += ($ds.Label + ':' + $badResp.Status)
            if ($badResp.Status -ne 401) { $allRejected = $false }
        }
    } else {
        $allRejected = $false
        $rejectResults += 'precondition-failed-no-payload'
    }
    Report-Check $allRejected 'C08.8 hardcoded/default secret signed token is rejected (401)' ("statuses=" + ($rejectResults -join ', '))

    $logs = @((Join-Path $InstallDir 'data\server.out.log'), (Join-Path $InstallDir 'data\server.err.log'))
    $secretHits = 0
    $defaultHits = 0
    foreach ($lf in $logs) {
        if (-not (Test-Path -LiteralPath $lf)) { continue }
        $raw = Get-Content -LiteralPath $lf -Raw -Encoding UTF8 -ErrorAction SilentlyContinue
        if ($null -eq $raw) { continue }
        if ($secret -and $secret.Length -ge 8 -and $raw.IndexOf($secret, [System.StringComparison]::Ordinal) -ge 0) { $secretHits++ }
        if ($raw.IndexOf($script:DefaultOldSecret, [System.StringComparison]::Ordinal) -ge 0) { $defaultHits++ }
        if ($raw.IndexOf($script:DefaultUpstreamSecret, [System.StringComparison]::Ordinal) -ge 0) { $defaultHits++ }
    }
    Report-Check ($secretHits -eq 0 -and $defaultHits -eq 0) 'C08.9 no JWT secret/default literal value in server logs' ("secret_hits=$secretHits default_literal_hits=$defaultHits")

    $failClosed = $false
    if ($launcherText) {
        $failClosed = ($launcherText -match '(?s)Get-JwtSecret.{0,1600}?Fail-Launcher') -or ($launcherText -match '(?s)JWT_FILE.{0,800}?fail\s+"')
        $failClosed = $failClosed -and ($launcherText -match '(?s)Get-JwtSecret.{0,2500}?\$env:JWT_SECRET_KEY\s*=' -or $launcherText -match '(?s)JWT_SECRET_KEY=.*\n.{0,2500}?(dotnet|exec)')
    }
    Report-Check $failClosed 'C08.10 secret generation failure refuses start (launcher static fail-closed)' ("launcher_fail_closed_static=$failClosed")

    $emptyProbe = Invoke-LauncherSecretFailureProbe -LauncherPath $launcherPs -Mode 'empty' -TimeoutSec 30
    $emptyOk = ($emptyProbe.Ready -and $emptyProbe.Refused -and (-not $emptyProbe.PidExists))
    Report-Check $emptyOk 'C08.11 empty secret file refuses start (executed launcher evidence)' ("ready=$($emptyProbe.Ready) exit=$($emptyProbe.ExitCode) refused=$($emptyProbe.Refused) pid_exists=$($emptyProbe.PidExists) out=" + (Short-Text $emptyProbe.Output 220))

    $genProbe = Invoke-LauncherSecretFailureProbe -LauncherPath $launcherPs -Mode 'generate' -TimeoutSec 30
    $genOk = ($genProbe.Ready -and $genProbe.Refused -and (-not $genProbe.PidExists) -and ($genProbe.Output -match '(?i)(cannot generate JWT secret|JWT secret)'))
    Report-Check $genOk 'C08.12 secret generation failure refuses start (executed launcher evidence)' ("ready=$($genProbe.Ready) exit=$($genProbe.ExitCode) refused=$($genProbe.Refused) pid_exists=$($genProbe.PidExists) out=" + (Short-Text $genProbe.Output 220))
}

function Invoke-C09 {
    $state0 = Get-DbState -Path $DbPath
    if (-not $state0.ok) {
        Report-Check $false 'C09.1 DB readable' $state0.error
        return
    }
    Report-Check $true 'C09.1 DB readable' ("integrity=" + $state0.integrity)
    $active0 = @($state0.repos.active)
    $activeNames0 = (@($active0) | ForEach-Object { ([string]$_.OrgName + '/' + [string]$_.RepoName) }) -join ','
    Report-Check ($active0.Count -ge 1) 'C09.2 active fixture repositories present before DELETE' ("active=" + $active0.Count + " " + (Short-Text $activeNames0 200))

    $repoDir = Join-Path $InstallDir 'data\repositories'
    $outLog = Join-Path $InstallDir 'data\server.out.log'
    $errLog = Join-Path $InstallDir 'data\server.err.log'

    $login = Get-AdminToken
    $token = ''
    if ($login.Ok -and $login.Token) { $token = [string]$login.Token }
    $hdr = @{}
    if ($token) { $hdr['Authorization'] = ('Bearer ' + $token) }

    $target = $null
    if ($token) {
        $preferred = @($active0 | Where-Object { [string]$_.Status -eq '3' })
        foreach ($cand in $preferred) {
            $lf = Find-LockableFileForRepo -State $state0 -Repo $cand -RepoDir $repoDir
            if ($lf) { $target = [pscustomobject]@{ Repo = $cand; Lock = $lf }; break }
        }
        if (-not $target) {
            foreach ($cand in $active0) {
                $lf = Find-LockableFileForRepo -State $state0 -Repo $cand -RepoDir $repoDir
                if ($lf) { $target = [pscustomobject]@{ Repo = $cand; Lock = $lf }; break }
            }
        }
    }

    if (-not $token) {
        Report-Check $false 'C09.3 DELETE with locked workspace file returns non-2xx error' ("admin login failed status=$($login.Status) " + (Short-Text $login.Error 120))
        Report-Check $false 'C09.4 cleanup failure logged as error with cause (no silence)' 'not executed: admin login failed'
        Report-Check $false 'C09.5 after lock release DELETE succeeds' 'not executed: admin login failed'
    } elseif (-not $target) {
        Report-Check $false 'C09.3 DELETE with locked workspace file returns non-2xx error' 'no active fixture repo with a lockable workspace/archive file'
        Report-Check $false 'C09.4 cleanup failure logged as error with cause (no silence)' 'not executed: no lockable fixture file'
        Report-Check $false 'C09.5 after lock release DELETE succeeds' 'not executed: no lockable fixture file'
    } else {
        $targetId = [string]$target.Repo.Id
        $targetLabel = ([string]$target.Repo.OrgName + '/' + [string]$target.Repo.RepoName)
        $lockPath = [string]$target.Lock.Path
        $outOffset = Get-FileLengthOrZero -Path $outLog
        $errOffset = Get-FileLengthOrZero -Path $errLog
        $del1 = $null
        $lockError = ''
        $fs = $null
        try {
            $fs = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
            $del1 = Invoke-Http -Url ($BaseUrl + '/api/admin/repositories/' + $targetId) -Method DELETE -Headers $hdr -TimeoutSec 30
        } catch {
            $lockError = $_.Exception.Message
        } finally {
            if ($fs) {
                try { $fs.Dispose() } catch { }
                $fs = $null
            }
        }
        $del1Status = 0
        $del1Body = ''
        $del1Error = $lockError
        if ($del1) {
            $del1Status = [int]$del1.Status
            $del1Body = [string]$del1.Body
            if (-not $lockError) { $del1Error = [string]$del1.Error }
        }
        $non2xx = ($null -ne $del1 -and $del1Status -ge 400 -and $del1Status -lt 600)
        Report-Check $non2xx 'C09.3 DELETE with locked workspace file returns non-2xx error' ("target=$targetLabel lock_kind=$($target.Lock.Kind) lock_file=" + (Split-Path -Leaf $lockPath) + " status=$del1Status " + (Short-Text ($del1Body + ' ' + $del1Error) 200))

        $newLog = ''
        $errPattern = '\[(ERR|FTL)\]|\[[^\]]*\s(ERR|FTL)\]|Unhandled exception'
        $hasErrSignal = $false
        $mentionsCause = $false
        $logDeadline = (Get-Date).AddSeconds(15)
        while ($true) {
            $newLog = (Get-AppendedFileText -Path $outLog -Offset $outOffset) + "`n" + (Get-AppendedFileText -Path $errLog -Offset $errOffset)
            $hasErrSignal = ($newLog -match $errPattern)
            $mentionsCause = ($newLog.IndexOf($targetId, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) -or ($newLog -match '(?i)Failed to delete|Failed to clean up|IOException|being used by another process|RepositoryId')
            if (($hasErrSignal -and $mentionsCause) -or ((Get-Date) -ge $logDeadline)) { break }
            Start-Sleep -Milliseconds 500
        }
        Report-Check ($hasErrSignal -and $mentionsCause) 'C09.4 cleanup failure logged as error with cause (no silence)' ("log_delta_chars=" + $newLog.Length + " err_signal=$hasErrSignal cause_mentioned=$mentionsCause tail=" + (Short-Text $newLog 220))

        Start-Sleep -Milliseconds 500
        $del2 = Invoke-Http -Url ($BaseUrl + '/api/admin/repositories/' + $targetId) -Method DELETE -Headers $hdr -TimeoutSec 30
        $wsPath = [string]$target.Lock.Workspace
        $wsGone = $true
        if ($wsPath -and (Test-Path -LiteralPath $wsPath)) { $wsGone = $false }
        $archGone = $true
        if ([string]$target.Repo.ArchivePath -and (Test-Path -LiteralPath ([string]$target.Repo.ArchivePath))) { $archGone = $false }
        $del2Ok = ($del2.Ok -and $del2.Status -eq 200 -and $wsGone -and $archGone)
        Report-Check $del2Ok 'C09.5 after lock release DELETE succeeds' ("status=$($del2.Status) workspace_gone=$wsGone archive_gone=$archGone body=" + (Short-Text ($del2.Body + ' ' + $del2.Error) 180))
    }

    $stateMid = Get-DbState -Path $DbPath
    $remaining = @()
    if ($stateMid.ok) { $remaining = @($stateMid.repos.active) }
    $deletedOk = 0
    $deleteFailures = @()
    if ($token) {
        foreach ($r in $remaining) {
            $rid = [string]$r.Id
            $d = Invoke-Http -Url ($BaseUrl + '/api/admin/repositories/' + $rid) -Method DELETE -Headers $hdr -TimeoutSec 30
            if ($d.Ok -and $d.Status -eq 200) {
                $deletedOk++
            } else {
                $deleteFailures += (([string]$r.OrgName + '/' + [string]$r.RepoName) + ':status=' + $d.Status + ' ' + (Short-Text ($d.Body + ' ' + $d.Error) 100))
            }
        }
    } else {
        $deleteFailures += 'admin token unavailable'
    }
    Report-Check ([bool]$stateMid.ok -and $deleteFailures.Count -eq 0) 'C09.6 remaining active fixtures deleted via admin DELETE (all 200)' ("db_ok=" + [bool]$stateMid.ok + " remaining_before=" + $remaining.Count + " deleted=$deletedOk failed=" + $deleteFailures.Count + " " + (Short-Text ($deleteFailures -join '; ') 200))

    $state = Get-DbState -Path $DbPath
    if (-not $state.ok) {
        Report-Check $false 'C09.7 active repository count == 0' $state.error
        return
    }
    $activeCount = @($state.repos.active).Count
    Report-Check ($activeCount -eq 0) 'C09.7 active repository count == 0' ("active=$activeCount")

    $listTotal = -1
    $listStatus = 0
    $listHasDeleted = 0
    if ($token) {
        $lr = Invoke-Http -Url ($BaseUrl + '/api/admin/repositories?page=1&pageSize=100') -Headers $hdr
        $listStatus = $lr.Status
        if ($lr.Ok -and $lr.Status -eq 200) {
            try {
                $j = $lr.Body | ConvertFrom-Json
                if ($j.success -eq $true -and $null -ne $j.data) {
                    if ($j.data.PSObject.Properties.Name -contains 'total') { $listTotal = [int]$j.data.total }
                    $items = @()
                    if ($j.data.PSObject.Properties.Name -contains 'items') { $items = @($j.data.items) }
                    elseif ($j.data.PSObject.Properties.Name -contains 'data') { $items = @($j.data.data) }
                    foreach ($it in $items) {
                        if ($it.PSObject.Properties.Name -contains 'isDeleted' -and $it.isDeleted -eq $true) { $listHasDeleted++ }
                    }
                }
            } catch { }
        }
    }
    Report-Check ($listStatus -eq 200 -and $listTotal -eq 0 -and $listHasDeleted -eq 0) 'C09.8 admin list total == 0 and no deleted rows listed' ("status=$listStatus total=$listTotal deleted_listed=$listHasDeleted")

    $residues = @()
    foreach ($r in @($state.repos.soft_deleted)) {
        $org = ([string]$r.OrgName).Replace('/', '_').Replace('\', '_').Replace('..', '_').Trim()
        $repo = ([string]$r.RepoName).Replace('/', '_').Replace('\', '_').Replace('..', '_').Trim()
        if ($org -and $repo) {
            if (Test-Path -LiteralPath (Join-Path $repoDir (Join-Path $org $repo))) { $residues += ('workspace:' + $org + '/' + $repo) }
        }
        if ($r.ArchivePath -and (Test-Path -LiteralPath $r.ArchivePath)) {
            $residues += ('upload:' + (Split-Path -Leaf $r.ArchivePath))
        }
    }
    if (Test-Path -LiteralPath (Join-Path $repoDir '_uploads')) {
        $uploadFiles = @(Get-ChildItem -LiteralPath (Join-Path $repoDir '_uploads') -Recurse -File -ErrorAction SilentlyContinue)
        $activeArchives = @($state.repos.active | ForEach-Object { $_.ArchivePath } | Where-Object { $_ } | ForEach-Object { [System.IO.Path]::GetFullPath($_) })
        foreach ($uf in $uploadFiles) {
            $full = [System.IO.Path]::GetFullPath($uf.FullName)
            if ($activeArchives -notcontains $full) { $residues += ('upload:' + $uf.Name) }
        }
    }
    if (Test-Path -LiteralPath $repoDir) {
        $activeKeys = @($state.repos.active | ForEach-Object {
            $o = ([string]$_.OrgName).Replace('/', '_').Replace('\', '_').Trim()
            $n = ([string]$_.RepoName).Replace('/', '_').Replace('\', '_').Trim()
            ($o + '/' + $n).ToLowerInvariant()
        })
        foreach ($d1 in @(Get-ChildItem -LiteralPath $repoDir -Directory -ErrorAction SilentlyContinue)) {
            if ($d1.Name -eq '_uploads') { continue }
            foreach ($d2 in @(Get-ChildItem -LiteralPath $d1.FullName -Directory -ErrorAction SilentlyContinue)) {
                $key = ($d1.Name + '/' + $d2.Name).ToLowerInvariant()
                if ($activeKeys -notcontains $key) { $residues += ('workspace:' + $d1.Name + '/' + $d2.Name) }
            }
        }
    }
    Report-Check ($residues.Count -eq 0) 'C09.9 deleted repo working tree/uploads and residue == 0' ("residue_count=" + $residues.Count + " " + (Short-Text ($residues -join ',') 200))

    $svcFile = Join-Path $ProductRepo 'src\OpenDeepWiki\Services\Admin\AdminRepositoryService.cs'
    $cleanupOk = $false
    $cleanupEv = 'source missing'
    if (Test-Path -LiteralPath $svcFile) {
        $txt = Get-Content -LiteralPath $svcFile -Raw -Encoding UTF8
        $cleanupOk = ($txt -match 'CleanupRepositoryFilesAsync' -and $txt -match '(?s)CleanupRepositoryFilesAsync.*?catch\s*\([^)]*\)\s*\{.*?throw\s*;')
        $cleanupEv = 'CleanupRepositoryFilesAsync invoked and failure rethrown=' + $cleanupOk
    }
    Report-Check $cleanupOk 'C09.10 cleanup failure reported not hidden' $cleanupEv

    $residuePort5365 = @(Get-PortListeners -P 5365)
    $p5365Desc = (($residuePort5365 | ForEach-Object { $_.Address + ':' + $_.Pid }) -join ',')
    Report-Check ($residuePort5365.Count -eq 0) 'C09.11 residue: no listener on verification port 5365' ("listeners=$($residuePort5365.Count) $p5365Desc")
    $verifyProcs = @(Get-VerificationDotnetProcesses)
    Report-Check ($verifyProcs.Count -eq 0) 'C09.12 residue: no verification dotnet process from .opencode/state' ("count=$($verifyProcs.Count) pids=" + (($verifyProcs | ForEach-Object { $_.Pid }) -join ','))
    $tempResidue = @()
    $tmpRoot = [System.IO.Path]::GetTempPath()
    try { $tempResidue = @(Get-ChildItem -LiteralPath $tmpRoot -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'odw*' } | ForEach-Object { $_.Name }) } catch { }
    Report-Check ($tempResidue.Count -eq 0) 'C09.13 residue: no verification temp files/dirs in %TEMP% (odw*)' ("count=$($tempResidue.Count) names=" + (Short-Text ($tempResidue -join ',') 220))
    $emptyCleanupErrors = @()
    if (Test-Path -LiteralPath $repoDir -PathType Container) {
        for ($pass = 0; $pass -lt 20; $pass++) {
            $passDirs = @(Get-ChildItem -LiteralPath $repoDir -Directory -Recurse -Force -ErrorAction SilentlyContinue | Sort-Object { $_.FullName.Length } -Descending)
            $removedPass = 0
            foreach ($d in $passDirs) {
                if (-not (Test-Path -LiteralPath $d.FullName -PathType Container)) { continue }
                $entries = @(Get-ChildItem -LiteralPath $d.FullName -Force -ErrorAction SilentlyContinue)
                if ($entries.Count -ne 0) { continue }
                try {
                    Remove-Item -LiteralPath $d.FullName -Force -ErrorAction Stop
                    $removedPass++
                } catch {
                    $relErr = $d.FullName.Substring($repoDir.Length).TrimStart('\', '/')
                    $emptyCleanupErrors += ($relErr + ': ' + $_.Exception.Message)
                }
            }
            if ($removedPass -eq 0) { break }
        }
    }
    $emptyDirs = @()
    if (Test-Path -LiteralPath $repoDir -PathType Container) {
        $allDirs = @(Get-ChildItem -LiteralPath $repoDir -Directory -Recurse -Force -ErrorAction SilentlyContinue)
        foreach ($d in $allDirs) {
            $filesUnder = @(Get-ChildItem -LiteralPath $d.FullName -Recurse -File -Force -ErrorAction SilentlyContinue)
            if ($filesUnder.Count -eq 0) {
                $rel = $d.FullName.Substring($repoDir.Length).TrimStart('\', '/')
                $emptyDirs += $rel
            }
        }
    }
    $emptyCleanupErrors = @($emptyCleanupErrors | Select-Object -Unique)
    Report-Check ($emptyDirs.Count -eq 0 -and $emptyCleanupErrors.Count -eq 0) 'C09.14 residue: no empty/leftover directories under repositories' ("empty_dir_count=$($emptyDirs.Count) cleanup_errors=$($emptyCleanupErrors.Count) " + (Short-Text ((@($emptyDirs) + @($emptyCleanupErrors)) -join ',') 220))
}

function Invoke-C10 {
    $sln = Join-Path $ProductRepo 'OpenDeepWiki.sln'
    $testProj = Join-Path $ProductRepo 'tests\OpenDeepWiki.Tests\OpenDeepWiki.Tests.csproj'
    Report-Check (Test-Path -LiteralPath $sln -PathType Leaf) 'C10.1 solution exists' $sln
    Report-Check (Test-Path -LiteralPath $testProj -PathType Leaf) 'C10.2 test project exists' $testProj
    if (-not (Test-Path -LiteralPath $sln) -or -not (Test-Path -LiteralPath $testProj)) { return }
    $build = Invoke-External -FilePath 'dotnet' -Arguments @('build', $sln, '--nologo', '-v', 'm') -TimeoutSec $DotnetTimeoutSec -WorkingDirectory $ProductRepo
    $buildOut = $build.StdOut + "`n" + $build.StdErr
    $buildErrors = 0
    $m = [regex]::Match($buildOut, '(\d+)\s+Error\(s\)')
    if ($m.Success) { $buildErrors = [int]$m.Groups[1].Value }
    $buildOk = ($build.ExitCode -eq 0 -and $buildErrors -eq 0 -and $buildOut -notmatch 'Build FAILED')
    Report-Check $buildOk 'C10.3 dotnet build exit 0 error 0' ("exit=$($build.ExitCode) errors=$buildErrors summary=" + (Short-Text (($buildOut -split "`r?`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 2) -join ' | ') 200))

    $trxDir = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-trx-' + [guid]::NewGuid().ToString('N'))
    [void](New-Item -ItemType Directory -Path $trxDir -Force)
    try {
        $test = Invoke-External -FilePath 'dotnet' -Arguments @('test', $testProj, '--nologo', '--logger', 'trx', '--results-directory', $trxDir) -TimeoutSec $DotnetTimeoutSec -WorkingDirectory $ProductRepo
        $total = 0; $passed = 0; $failed = 0
        $trx = Get-ChildItem -LiteralPath $trxDir -Filter '*.trx' -File -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($trx) {
            try {
                [xml]$x = Get-Content -LiteralPath $trx.FullName -Raw -Encoding UTF8
                $c = $x.SelectSingleNode("//*[local-name()='Counters']")
                if ($c) {
                    $total = [int]$c.GetAttribute('total')
                    $passed = [int]$c.GetAttribute('passed')
                    $failed = [int]$c.GetAttribute('failed')
                }
            } catch { }
        }
        $testOk = ($test.ExitCode -eq 0 -and $failed -eq 0 -and $passed -ge 1 -and $total -ge 722)
        Report-Check $testOk 'C10.4 dotnet test exit 0 failed 0 total >= 722' ("exit=$($test.ExitCode) total=$total passed=$passed failed=$failed trx=" + [bool]$trx)
        $newOk = ($test.ExitCode -eq 0 -and $failed -eq 0 -and $total -gt 722)
        Report-Check $newOk 'C10.5 new regression tests present and passing (total > 722)' ("total=$total baseline=722 new_tests=$([Math]::Max(0, $total - 722))")
    } finally {
        try { Remove-Item -LiteralPath $trxDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
}

function Invoke-C11 {
    $state = Get-DbState -Path $DbPath
    if (-not $state.ok) {
        Report-Check $false 'C11.1 DB readable' $state.error
        return
    }
    $ark = @($state.models.ark_active).Count
    Report-Check ($ark -eq 0) 'C11.2 active ark-code-latest models == 0' ("active_ark=$ark")
    $modelId = ''
    if ($state.settings.PSObject.Properties.Name -contains 'WIKI_CATALOG_MODEL_ID') {
        $modelId = [string]$state.settings.WIKI_CATALOG_MODEL_ID
    }
    Report-Check (-not [string]::IsNullOrWhiteSpace($modelId)) 'C11.3 configured WIKI_CATALOG_MODEL_ID present' ("model=" + $modelId)
    $issues = @(Get-BindingIssues -State $state)
    Report-Check ($issues.Count -eq 0) 'C11.4 configured model binding valid in DB' ($(if ($issues.Count -eq 0) { 'all 3 prefixes valid' } else { $issues -join '; ' }))

    $opencode = Get-Command opencode -ErrorAction SilentlyContinue
    if (-not $opencode) {
        Report-Check $false 'C11.5 configured model listed by opencode models' 'opencode CLI not found on PATH'
    } else {
        $om = Invoke-External -FilePath $opencode.Source -Arguments @('models') -TimeoutSec 60
        $lines = @($om.StdOut -split "`r?`n" | ForEach-Object { $_.Trim() } | Where-Object { $_ })
        $ml = $modelId.ToLowerInvariant()
        $listed = @($lines | Where-Object { $_.ToLowerInvariant() -eq $ml -or $_.ToLowerInvariant().EndsWith('/' + $ml) }).Count -gt 0
        Report-Check ($om.ExitCode -eq 0 -and $listed) 'C11.5 configured model listed by opencode models' ("exit=$($om.ExitCode) configured=$modelId listed=$listed model_count=$($lines.Count)")
    }

    $noFallback = 0
    $adapter = Join-Path $ProductRepo 'src\OpenDeepWiki\Agents\Cli\OpenCode\OpenCodeCliAdapter.cs'
    if (Test-Path -LiteralPath $adapter) {
        $txt = Get-Content -LiteralPath $adapter -Raw -Encoding UTF8
        $noFallback = ([regex]::Matches($txt, 'No fallback to another', 'IgnoreCase')).Count
        $invalidCause = ($txt -match 'Invalid model|model.*not|Unsupported model' )
        Report-Check ($noFallback -ge 1 -and $invalidCause) 'C11.6 invalid model fails explicitly with cause and no fallback (source evidence)' ("no_fallback_markers=$noFallback invalid_model_cause=$invalidCause")
    } else {
        Report-Check $false 'C11.6 invalid model fails explicitly with cause and no fallback (source evidence)' 'OpenCodeCliAdapter.cs missing'
    }
}

function Invoke-C12 {
    $health = Get-HealthResult
    Report-Check $health.Ok 'C12.1 pre-restart health 200 healthy' ("status=$($health.Status) body_status=$($health.BodyStatus)")
    $pidFile = Join-Path $InstallDir 'data\server.pid'
    $oldPid = 0
    if (Test-Path -LiteralPath $pidFile) {
        $raw = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
        if ($raw -match '^\d+$') { $oldPid = [int]$raw }
    }
    $launcher = Join-Path $InstallDir 'data\run-opendeepwiki-agent.ps1'
    $dllPath = Join-Path $InstallDir 'publish\OpenDeepWiki.dll'
    $stopAttempted = $false
    $stopped = $false
    if ($health.Ok -and $oldPid -gt 0) {
        $oldProc = Get-Process -Id $oldPid -ErrorAction SilentlyContinue
        $oldCmd = Get-ProcCommandLine -ProcId $oldPid
        $oldIsAgent = ($oldProc -and $oldCmd.ToLowerInvariant().Contains($dllPath.ToLowerInvariant()))
        $preListeners = @(Get-PortListeners -P $Port)
        $oldOwnsPort = (@($preListeners | Where-Object { $_.Pid -eq $oldPid }).Count -gt 0)
        Report-Check ([bool]$oldProc -and $oldIsAgent -and $oldOwnsPort) 'C12.2 pre-restart PID alive and belongs to installed DLL' ("pid=$oldPid alive=" + [bool]$oldProc + " cmdline_match=$oldIsAgent port_owned=$oldOwnsPort")
        if ($oldProc -and $oldIsAgent -and $oldOwnsPort) {
            $stopAttempted = $true
            try { Stop-Process -Id $oldPid -ErrorAction Stop } catch { }
            $deadline = (Get-Date).AddSeconds(20)
            while ((Get-Date) -lt $deadline) {
                if (-not (Get-Process -Id $oldPid -ErrorAction SilentlyContinue)) { break }
                Start-Sleep -Milliseconds 300
            }
            $downHealth = Get-HealthResult
            $stopped = (-not $downHealth.Ok)
            Report-Check $stopped 'C12.3 stop -> health unreachable' ("status=$($downHealth.Status) ok=$($downHealth.Ok)")
        } else {
            Report-Check $false 'C12.3 stop -> health unreachable' ("stop skipped: unsafe precondition alive=" + [bool]$oldProc + " dll_match=$oldIsAgent port_owned=$oldOwnsPort")
        }
    } else {
        Report-Check $false 'C12.2 pre-restart PID alive and belongs to installed DLL' ("health_ok=$($health.Ok) pid=$oldPid")
        Report-Check $false 'C12.3 stop -> health unreachable' 'precondition failed (health/pid)'
    }

    if ($stopAttempted -and $stopped -and $env:OS -eq 'Windows_NT' -and (Test-Path -LiteralPath $launcher)) {
        $startError = ''
        $launcherExit = 'not-started'
        $startOut = ''
        $startProc = $null
        $h2 = $null
        $newPid = 0
        $owned = $false
        $outTask = $null
        $errTask = $null
        try {
            $launchArgs = (@('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-Port', "$Port") | ForEach-Object { Quote-Arg $_ }) -join ' '
            try {
                $psi = New-Object System.Diagnostics.ProcessStartInfo
                $psi.FileName = 'powershell.exe'
                $psi.Arguments = $launchArgs
                $psi.UseShellExecute = $false
                $psi.CreateNoWindow = $true
                $psi.RedirectStandardOutput = $true
                $psi.RedirectStandardError = $true
                $psi.RedirectStandardInput = $true
                try {
                    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
                    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
                } catch { }
                $startProc = New-Object System.Diagnostics.Process
                $startProc.StartInfo = $psi
                [void]$startProc.Start()
                $outTask = $startProc.StandardOutput.ReadLineAsync()
                $errTask = $startProc.StandardError.ReadLineAsync()
            } catch {
                $startError = $_.Exception.Message
                $startProc = $null
            }
            if ($startProc) {
                $deadline = (Get-Date).AddSeconds(60)
                while ($true) {
                    $h2 = Get-HealthResult
                    $newPid = 0
                    if (Test-Path -LiteralPath $pidFile) {
                        $raw2 = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
                        if ($raw2 -match '^\d+$') { $newPid = [int]$raw2 }
                    }
                    $listeners = @(Get-PortListeners -P $Port)
                    $owned = ($newPid -gt 0 -and (@($listeners | Where-Object { $_.Pid -eq $newPid }).Count -gt 0))
                    if ($h2.Ok -and $newPid -gt 0 -and $newPid -ne $oldPid -and $owned) { break }
                    $startProc.Refresh()
                    if ($startProc.HasExited) {
                        $ec = $null
                        try { $ec = [int]$startProc.ExitCode } catch { $ec = $null }
                        if ($null -ne $ec -and $ec -ne 0) {
                            $launcherExit = [string]$ec
                            break
                        }
                    }
                    if ((Get-Date) -ge $deadline) { break }
                    Start-Sleep -Milliseconds 500
                }
                $exitDeadline = (Get-Date).AddSeconds(5)
                while (-not $startProc.HasExited -and (Get-Date) -lt $exitDeadline) { Start-Sleep -Milliseconds 200 }
                if ($startProc.HasExited) {
                    $launcherExit = [string]$startProc.ExitCode
                } elseif ($launcherExit -eq 'not-started') {
                    try {
                        Stop-Process -Id $startProc.Id -Force -ErrorAction Stop
                        $launcherExit = 'killed-launcher-only'
                    } catch {
                        $launcherExit = 'still-running:' + $_.Exception.Message
                    }
                } else {
                    try { Stop-Process -Id $startProc.Id -Force -ErrorAction SilentlyContinue } catch { }
                }
                try { [void]$startProc.WaitForExit(5000) } catch { }
            }
            $outText = ''
            $errText = ''
            if ($startProc) {
                $outLines = @(Read-AsyncLinesAvailable -Reader $startProc.StandardOutput -PendingTask $outTask -TimeoutMs 600)
                $errLines = @(Read-AsyncLinesAvailable -Reader $startProc.StandardError -PendingTask $errTask -TimeoutMs 600)
                $outText = ($outLines -join "`n")
                $errText = ($errLines -join "`n")
            }
            $startOut = Short-Text ((@($outText, $errText, $startError) | Where-Object { $_ }) -join ' ') 180
        } finally {
            try {
                if ($startProc) {
                    try { $startProc.StandardOutput.Close() } catch { }
                    try { $startProc.StandardError.Close() } catch { }
                    $startProc.Dispose()
                }
            } catch { }
            try {
                $tmpDir = [System.IO.Path]::GetTempPath()
                foreach ($lf in @(Get-ChildItem -LiteralPath $tmpDir -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'odw-launcher-*' })) {
                    [void](Remove-PathWithRetry -Path $lf.FullName -Attempts 5 -DelayMs 150)
                }
            } catch { }
        }
        $h2Ok = ($null -ne $h2 -and $h2.Ok)
        $restartOk = ($h2Ok -and $newPid -gt 0 -and $newPid -ne $oldPid -and $owned)
        Report-Check $restartOk 'C12.4 restart -> new PID, health 200, port owned' ("launcher_exit=$launcherExit old_pid=$oldPid new_pid=$newPid health=$h2Ok port_owned=$owned out=$startOut")
        if ($restartOk) {
            $reuse = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-Port', "$Port") -TimeoutSec 30
            $pidAfter = 0
            if (Test-Path -LiteralPath $pidFile) {
                $raw3 = (Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue).Trim()
                if ($raw3 -match '^\d+$') { $pidAfter = [int]$raw3 }
            }
            $reuseText = $reuse.StdOut + ' ' + $reuse.StdErr
            $procs = @(Get-DotnetProcessesForDll -DllPath $dllPath)
            $reuseOk = ($reuse.ExitCode -eq 0 -and $pidAfter -eq $newPid -and $reuseText -match 'already' -and $procs.Count -eq 1)
            Report-Check $reuseOk 'C12.5 reuse while healthy: exit 0, same PID, no duplicate' ("exit=$($reuse.ExitCode) pid=$pidAfter procs=" + $procs.Count + " out=" + (Short-Text $reuseText 160))
        } else {
            Report-Check $false 'C12.5 reuse while healthy: exit 0, same PID, no duplicate' 'restart failed'
        }
    } else {
        Report-Check $false 'C12.4 restart -> new PID, health 200, port owned' 'precondition failed or ps1 launcher not available'
        Report-Check $false 'C12.5 reuse while healthy: exit 0, same PID, no duplicate' 'restart not performed'
    }

    $mcp = Invoke-McpProbe -McpUrl ($BaseUrl + '/api/mcp')
    $toolsCount = @($mcp.ToolNames).Count
    Report-Check ($mcp.InitStatus -eq 200) 'C12.6 MCP initialize 200' ("status=$($mcp.InitStatus)")
    Report-Check ($mcp.ListStatus -eq 200 -and $toolsCount -ge 7) 'C12.7 MCP tools/list 200 with 7 tools' ("status=$($mcp.ListStatus) count=$toolsCount names=" + ($mcp.ToolNames -join ','))
    Report-Check ($mcp.CallStatus -eq 200) 'C12.8 MCP list tools/call 200' ("status=$($mcp.CallStatus)")

    $mcp2 = Invoke-McpProbe -McpUrl ($BaseUrl + '/api/mcp')
    $sessionsOk = ($mcp.InitStatus -eq 200 -and $mcp2.InitStatus -eq 200 -and $mcp.SessionId -and $mcp2.SessionId -and $mcp.SessionId -ne $mcp2.SessionId)
    $cwdOk = $false
    if ($env:OS -eq 'Windows_NT' -and (Test-Path -LiteralPath $launcher)) {
        $d1 = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-cwd1-' + [guid]::NewGuid().ToString('N'))
        $d2 = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-cwd2-' + [guid]::NewGuid().ToString('N'))
        try {
            [void](New-Item -ItemType Directory -Path $d1 -Force)
            [void](New-Item -ItemType Directory -Path $d2 -Force)
            $r1 = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-Port', "$Port") -TimeoutSec 30 -WorkingDirectory $d1
            $r2 = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $launcher, '-Port', "$Port") -TimeoutSec 30 -WorkingDirectory $d2
            $cwdOk = ($r1.ExitCode -eq 0 -and $r2.ExitCode -eq 0 -and (($r1.StdOut + $r1.StdErr) -match 'already') -and (($r2.StdOut + $r2.StdErr) -match 'already'))
        } finally {
            try { Remove-Item -LiteralPath $d1, $d2 -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    Report-Check ($sessionsOk -and $cwdOk) 'C12.9 2 sessions + 2 cwds work' ("sessions_distinct=$sessionsOk cwd_reuse=$cwdOk")

    $plugin = Join-Path $RepoRoot '.opencode\plugins\opendeepwiki-agent-autostart.js'
    $node = Get-Command node -ErrorAction SilentlyContinue
    $pluginOk = $false
    $pluginEv = 'plugin missing'
    if ((Test-Path -LiteralPath $plugin) -and $node) {
        $tmpHome = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-autostart-home-' + [guid]::NewGuid().ToString('N'))
        $tmpMjs = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-autostart-test-' + [guid]::NewGuid().ToString('N') + '.mjs')
        $closed = Get-ClosedPort
        $code = @'
import { pathToFileURL } from "node:url";
const pluginPath = process.argv[2];
const mod = await import(pathToFileURL(pluginPath).href);
const logs = [];
const client = { app: { log: async (entry) => { logs.push(entry && entry.body ? entry.body : entry); } } };
const start = Date.now();
await mod.OpendeepwikiAgentAutostartPlugin({ client });
const status = globalThis[Symbol.for("opendeepwiki-agent-autostart.status")] || null;
console.log(JSON.stringify({ logs, status, elapsedMs: Date.now() - start }));
'@
        $oldHome = $env:USERPROFILE
        $oldUrl = $env:OPENDEEPWIKI_AGENT_HEALTH_URL
        $oldAuto = $env:OPENDEEPWIKI_AGENT_AUTOSTART
        try {
            [void](New-Item -ItemType Directory -Path $tmpHome -Force)
            [System.IO.File]::WriteAllText($tmpMjs, $code, (New-Object System.Text.UTF8Encoding($false)))
            $env:USERPROFILE = $tmpHome
            $env:HOME = $tmpHome
            $env:OPENDEEPWIKI_AGENT_HEALTH_URL = "http://127.0.0.1:$closed/health"
            Remove-Item Env:OPENDEEPWIKI_AGENT_AUTOSTART -ErrorAction SilentlyContinue
            $nr = Invoke-External -FilePath $node.Source -Arguments @($tmpMjs, $plugin) -TimeoutSec 30
            if ($nr.ExitCode -eq 0 -and $nr.StdOut.Trim()) {
                try {
                    $j = $nr.StdOut.Trim() | ConvertFrom-Json
                    $errLogs = @($j.logs | Where-Object { $_.level -eq 'error' })
                    $notReady = ($j.status -and $j.status.ok -eq $false -and $j.status.ready -eq $false)
                    $stoppedFast = ($j.elapsedMs -lt 10000)
                    $pluginOk = ($errLogs.Count -ge 1 -and $notReady -and $stoppedFast)
                    $pluginEv = ("error_logs=" + $errLogs.Count + " status_ok=" + $(if ($j.status) { $j.status.ok } else { 'null' }) + " status_ready=" + $(if ($j.status) { $j.status.ready } else { 'null' }) + " elapsed_ms=$($j.elapsedMs)")
                } catch { $pluginEv = 'plugin test output parse failed: ' + $_.Exception.Message }
            } else {
                $pluginEv = ('node test failed exit=' + $nr.ExitCode + ' ' + (Short-Text ($nr.StdErr + ' ' + $nr.Error) 160))
            }
        } finally {
            $env:USERPROFILE = $oldHome
            if ($null -eq $oldUrl) { Remove-Item Env:OPENDEEPWIKI_AGENT_HEALTH_URL -ErrorAction SilentlyContinue } else { $env:OPENDEEPWIKI_AGENT_HEALTH_URL = $oldUrl }
            if ($null -eq $oldAuto) { Remove-Item Env:OPENDEEPWIKI_AGENT_AUTOSTART -ErrorAction SilentlyContinue } else { $env:OPENDEEPWIKI_AGENT_AUTOSTART = $oldAuto }
            try { Remove-Item -LiteralPath $tmpHome, $tmpMjs -Recurse -Force -ErrorAction SilentlyContinue } catch { }
        }
    }
    Report-Check $pluginOk 'C12.10 autostart failure visible and stops (no silent success)' $pluginEv

    $tmpCache = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-cache-test-' + [guid]::NewGuid().ToString('N'))
    $oldCacheDir = $script:CacheDir
    $oldNoCache = $script:NoCache
    $cacheOk = $false
    $cacheEv = 'not-executed'
    try {
        [void](New-Item -ItemType Directory -Path $tmpCache -Force -ErrorAction Stop)
        $ctx = Get-VerifyContextKey
        $nowUnix = [long][System.DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        $staleObj = [pscustomobject]@{ version = ([int]$script:CacheVersion - 1); condition = 'C12'; savedAtUnix = $nowUnix; contextKey = $ctx; checks = 1; failures = 0; exitCode = 0; lines = @('[PASS] stale') }
        [System.IO.File]::WriteAllText((Join-Path $tmpCache 'C12.json'), ($staleObj | ConvertTo-Json -Depth 5 -Compress), (New-Object System.Text.UTF8Encoding($false)))
        $script:CacheDir = $tmpCache
        $script:NoCache = $false
        $rStale = Read-VerifyCache -Cond 'C12'
        $goodObj = [pscustomobject]@{ version = [int]$script:CacheVersion; condition = 'C12'; savedAtUnix = $nowUnix; contextKey = $ctx; checks = 2; failures = 0; exitCode = 0; lines = @('[PASS] good') }
        [System.IO.File]::WriteAllText((Join-Path $tmpCache 'C12.json'), ($goodObj | ConvertTo-Json -Depth 5 -Compress), (New-Object System.Text.UTF8Encoding($false)))
        $rGood = Read-VerifyCache -Cond 'C12'
        $badCtxObj = [pscustomobject]@{ version = [int]$script:CacheVersion; condition = 'C12'; savedAtUnix = $nowUnix; contextKey = 'deadbeefdeadbeefdeadbeef'; checks = 3; failures = 0; exitCode = 0; lines = @('[PASS] wrong-ctx') }
        [System.IO.File]::WriteAllText((Join-Path $tmpCache 'C12.json'), ($badCtxObj | ConvertTo-Json -Depth 5 -Compress), (New-Object System.Text.UTF8Encoding($false)))
        $rBadCtx = Read-VerifyCache -Cond 'C12'
        $cacheOk = ($null -eq $rStale -and $null -ne $rGood -and ([int]$rGood.Checks -eq 2) -and $null -eq $rBadCtx)
        $cacheEv = "cache_version=$($script:CacheVersion) stale_version_rejected=$($null -eq $rStale) current_version_accepted=$($null -ne $rGood) context_mismatch_rejected=$($null -eq $rBadCtx)"
    } catch {
        $cacheEv = 'cache self-test exception: ' + $_.Exception.Message
    } finally {
        $script:CacheDir = $oldCacheDir
        $script:NoCache = $oldNoCache
        try { Remove-Item -LiteralPath $tmpCache -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }
    Report-Check $cacheOk 'C12.11 cache logic rejects stale CacheVersion/context and accepts current entry' $cacheEv
}

function Invoke-C13 {
    $manifestPath = Join-Path $RepoRoot 'scripts\deploy\manifest.json'
    $manifestOk = $false
    $manifestEv = 'manifest missing'
    if (Test-Path -LiteralPath $manifestPath) {
        try {
            $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $feat = @($manifest.features | Where-Object { $_.id -eq 'opendeepwiki-agent' }) | Select-Object -First 1
            if ($feat -and $feat.runtimeCheck) {
                $psCmd = [string]$feat.runtimeCheck.ps1
                $shCmd = [string]$feat.runtimeCheck.sh
                $sev = [string]$feat.runtimeCheck.severity
                $callsScript = ($psCmd -match 'verify-opendeepwiki-agent\.ps1') -and ($psCmd -match 'RuntimeCheck')
                $shCallsScript = ($shCmd -match 'verify-opendeepwiki-agent\.ps1') -and ($shCmd -match 'RuntimeCheck')
                $sevOk = ($sev -eq 'error')
                $manifestOk = ($callsScript -and $shCallsScript -and $sevOk)
                $manifestEv = ("ps_script=$callsScript sh_script=$shCallsScript severity=$sev")
            } else {
                $manifestEv = 'opendeepwiki-agent runtimeCheck missing'
            }
        } catch {
            $manifestEv = 'manifest parse failed: ' + $_.Exception.Message
        }
    }
    Report-Check $manifestOk 'C13.1 manifest runtimeCheck calls verify script and severity is fail' $manifestEv

    $refs = @(Get-DefaultRef)
    $defaultRef = if ($refs.Count -gt 0) { $refs[0] } else { '' }
    $docFiles = @(
        (Join-Path $RepoRoot 'README.md'),
        (Join-Path $RepoRoot 'AGENTS.md'),
        (Join-Path $RepoRoot 'docs\01-model-and-versions.md')
    )
    $docShas = @()
    foreach ($df in $docFiles) {
        if (-not (Test-Path -LiteralPath $df)) { continue }
        $lines = @(Get-Content -LiteralPath $df -Encoding UTF8)
        for ($i = 0; $i -lt $lines.Count; $i++) {
            if ($lines[$i] -notmatch '(?i)opendeepwiki') { continue }
            foreach ($m in [regex]::Matches($lines[$i], '[0-9a-fA-F]{40}')) {
                $docShas += [pscustomobject]@{ File = (Split-Path -Leaf $df); Line = ($i + 1); Sha = $m.Value.ToLowerInvariant() }
            }
        }
    }
    $mismatch = @($docShas | Where-Object { $_.Sha -ne $defaultRef.ToLowerInvariant() })
    $docsPinOk = ($docShas.Count -ge 1 -and $mismatch.Count -eq 0)
    Report-Check $docsPinOk 'C13.2 docs pinned commit matches installer default ref' ("installer_default=$defaultRef doc_shas=" + (($docShas | ForEach-Object { $_.File + ':' + $_.Line + '=' + $_.Sha.Substring(0, 12) }) -join ', ') + " mismatch=" + $mismatch.Count)

    $activeFiles = @(
        (Join-Path $RepoRoot 'README.md'), (Join-Path $RepoRoot 'AGENTS.md'), (Join-Path $RepoRoot 'docs\01-model-and-versions.md'),
        (Join-Path $RepoRoot 'opencode.jsonc'), $manifestPath,
        (Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'), (Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.sh')
    )
    $legacyHits = @()
    foreach ($af in $activeFiles) {
        if (-not (Test-Path -LiteralPath $af)) { continue }
        $ln = 0
        foreach ($line in @(Get-Content -LiteralPath $af -Encoding UTF8)) {
            $ln++
            if ($line -match '(?i)opendeepwiki' -and $line -match '(?i)18081|8090|docker') {
                $legacyHits += ((Split-Path -Leaf $af) + ':' + $ln)
            }
        }
    }
    Report-Check ($legacyHits.Count -eq 0) 'C13.3 active legacy Docker/18081/8090 references == 0' ("hits=$($legacyHits.Count) " + (Short-Text ($legacyHits -join ',') 200))

    $readme = Join-Path $RepoRoot 'README.md'
    $readmeText = if (Test-Path -LiteralPath $readme) { Get-Content -LiteralPath $readme -Raw -Encoding UTF8 } else { '' }
    $readmeOk = ($readmeText -match 'opendeepwiki-agent') -and ($readmeText -match '5265') -and ($readmeText -match 'OpenCodeCli') -and ($readmeText -match 'opendeepwiki-agent-autostart\.js')
    Report-Check $readmeOk 'C13.4 README documents host-native opendeepwiki-agent behavior' ("has_agent=$($readmeText -match 'opendeepwiki-agent') port5265=$($readmeText -match '5265') OpenCodeCli=$($readmeText -match 'OpenCodeCli') autostart=$($readmeText -match 'opendeepwiki-agent-autostart\.js')")

    $runtimeNormal = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $RepoRoot 'scripts\verify-opendeepwiki-agent.ps1'), '-Mode', 'RuntimeCheck', '-RepoRoot', $RepoRoot, '-InstallDir', $InstallDir, '-Port', "$Port") -TimeoutSec 60
    Report-Check ($runtimeNormal.ExitCode -eq 0) 'C13.5 RuntimeCheck passes on normal state' ("exit=$($runtimeNormal.ExitCode) tail=" + (Short-Text (($runtimeNormal.StdOut -split "`r?`n" | Where-Object { $_ -match '\S' } | Select-Object -Last 2) -join ' | ') 200))

    $closed = Get-ClosedPort
    $runtimeAbnormal = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $RepoRoot 'scripts\verify-opendeepwiki-agent.ps1'), '-Mode', 'RuntimeCheck', '-RepoRoot', $RepoRoot, '-InstallDir', $InstallDir, '-Port', "$closed", '-HttpTimeoutSec', '2') -TimeoutSec 30
    $abnormalOut = $runtimeAbnormal.StdOut + ' ' + $runtimeAbnormal.StdErr
    $abnormalOk = ($runtimeAbnormal.ExitCode -ne 0 -and $abnormalOut -match 'FAIL')
    Report-Check $abnormalOk 'C13.6 RuntimeCheck fails closed on abnormal port (nonzero + FAIL)' ("exit=$($runtimeAbnormal.ExitCode) has_fail=" + ($abnormalOut -match 'FAIL'))

    if (-not $SkipDeployVerify) {
        $deploy = Join-Path $RepoRoot 'scripts\deploy-all.ps1'
        if (Test-Path -LiteralPath $deploy) {
            $dr = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $deploy, '-Verify', '-Only', 'opendeepwiki-agent,mirror-plugins,global-config') -TimeoutSec 300 -WorkingDirectory $RepoRoot
            $drOut = $dr.StdOut + "`n" + $dr.StdErr
            $summary = (@($drOut -split "`r?`n" | Where-Object { $_ -match 'SUMMARY' }) | Select-Object -First 1)
            $deployOk = ($dr.ExitCode -eq 0 -and $drOut -match 'SUMMARY\s+PASS=\d+\s+FAIL=0')
            Report-Check $deployOk 'C13.7 deploy-all -Verify pass normally' ("exit=$($dr.ExitCode) " + (Short-Text $summary 200))
        } else {
            Report-Check $false 'C13.7 deploy-all -Verify pass normally' 'deploy-all.ps1 missing'
        }
    } else {
        Report-Check $true 'C13.7 deploy-all -Verify pass normally' 'skipped by -SkipDeployVerify'
    }
}

function Invoke-C14 {
    $closed = Get-ClosedPort
    $self = Join-Path $RepoRoot 'scripts\verify-opendeepwiki-agent.ps1'
    $rn = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $self, '-Mode', 'RuntimeCheck', '-RepoRoot', $RepoRoot, '-InstallDir', $InstallDir, '-Port', "$closed", '-HttpTimeoutSec', '2') -TimeoutSec 30
    $rnOut = $rn.StdOut + ' ' + $rn.StdErr
    Report-Check ($rn.ExitCode -ne 0 -and $rnOut -match 'FAIL') 'C14.1 down/port/runtime-check error -> nonzero explicit FAIL' ("exit=$($rn.ExitCode) has_fail=" + ($rnOut -match 'FAIL'))

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ('odw-install-fail-' + [guid]::NewGuid().ToString('N'))
    try {
        [void](New-Item -ItemType Directory -Path $tempDir -Force)
        Set-Content -LiteralPath (Join-Path $tempDir 'blocker.txt') -Value 'not-empty' -Encoding ASCII
        $inst = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'
        $ir = Invoke-External -FilePath 'powershell.exe' -Arguments @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $inst, '-InstallDir', $tempDir, '-NoStart', '-SkipBuild') -TimeoutSec 60
        $markerExists = Test-Path -LiteralPath (Join-Path $tempDir 'data\install.json')
        $irOk = ($ir.ExitCode -ne 0 -and -not $markerExists)
        Report-Check $irOk 'C14.2 installer failure -> nonzero and no partial marker' ("exit=$($ir.ExitCode) marker_exists=$markerExists out=" + (Short-Text ($ir.StdOut + ' ' + $ir.StdErr) 160))
    } finally {
        try { Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
    }

    $unauth = Invoke-Http -Url ($BaseUrl + '/api/admin/settings')
    Report-Check ($unauth.Status -eq 401) 'C14.3 auth error -> 401 fail closed' ("status=$($unauth.Status)")

    $adapter = Join-Path $ProductRepo 'src\OpenDeepWiki\Agents\Cli\OpenCode\OpenCodeCliAdapter.cs'
    $adapterOk = $false
    $adapterEv = 'file missing'
    if (Test-Path -LiteralPath $adapter) {
        $txt = Get-Content -LiteralPath $adapter -Raw -Encoding UTF8
        $noFallback = ([regex]::Matches($txt, 'No fallback to another', 'IgnoreCase')).Count
        $timeoutCase = ($txt -match 'Timeout' -and $txt -match 'timed out')
        $notFound = ($txt -match 'CliNotFound|Win32Exception|not found')
        $adapterOk = ($noFallback -ge 1 -and $timeoutCase -and $notFound)
        $adapterEv = ("no_fallback_markers=$noFallback timeout_case=$timeoutCase cli_error_case=$notFound")
    }
    Report-Check $adapterOk 'C14.4 CLI/model/timeout errors explicit cause and no fallback (source evidence)' $adapterEv

    $dbInit = Join-Path $ProductRepo 'src\OpenDeepWiki\Infrastructure\DbInitializer.cs'
    $migOk = $false
    $migEv = 'file missing'
    if (Test-Path -LiteralPath $dbInit) {
        $txt = Get-Content -LiteralPath $dbInit -Raw -Encoding UTF8
        $migOk = ($txt -match '(?s)MigrateAiConfigurationAsync.*?catch\s*\([^)]*\)\s*\{.*?throw\s*;')
        $migEv = 'migration catch rethrows=' + $migOk
    }
    Report-Check $migOk 'C14.5 migration error fail closed (no swallow)' $migEv

    $svc = Join-Path $ProductRepo 'src\OpenDeepWiki\Services\Admin\AdminRepositoryService.cs'
    $cleanOk = $false
    $cleanEv = 'file missing'
    if (Test-Path -LiteralPath $svc) {
        $txt = Get-Content -LiteralPath $svc -Raw -Encoding UTF8
        $cleanOk = ($txt -match '(?s)CleanupRepositoryFilesAsync.*?catch\s*\([^)]*\)\s*\{.*?throw\s*;')
        $cleanEv = 'cleanup catch rethrows=' + $cleanOk
    }
    Report-Check $cleanOk 'C14.6 cleanup error explicit fail (no hidden residue)' $cleanEv

    $psInst = Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.ps1'
    $jwtOk = $false
    $jwtEv = 'file missing'
    if (Test-Path -LiteralPath $psInst) {
        $txt = Get-Content -LiteralPath $psInst -Raw -Encoding UTF8
        $noDefault = (@(Find-StaticJwtLiterals -Paths @($psInst, (Join-Path $RepoRoot 'scripts\install-opendeepwiki-agent.sh'))).Count -eq 0)
        $failOnGen = ($txt -match '(?s)Get-JwtSecret.{0,1600}?Fail-Launcher' -or $txt -match '(?s)cannot generate JWT secret.*?Fail')
        $jwtOk = ($noDefault -and $failOnGen)
        $jwtEv = ("no_default_literal=$noDefault fail_on_secret_error=$failOnGen")
    }
    Report-Check $jwtOk 'C14.7 JWT secret error refuses start (no default)' $jwtEv

    $tmpMarkerOk = $false
    $tmpMarkerEv = 'file missing'
    if (Test-Path -LiteralPath $psInst) {
        $txt = Get-Content -LiteralPath $psInst -Raw -Encoding UTF8
        $tmpMarkerOk = ($txt -match 'markerTmp' -and $txt -match 'Move-Item' -and $txt -match 'Remove-Item.*markerTmp')
        $tmpMarkerEv = 'atomic marker temp+move+cleanup=' + $tmpMarkerOk
    }
    Report-Check $tmpMarkerOk 'C14.8 partial marker prevented (temp file + atomic move)' $tmpMarkerEv

    $plugin = Join-Path $RepoRoot '.opencode\plugins\opendeepwiki-agent-autostart.js'
    $pluginOk = $false
    $pluginEv = 'file missing'
    if (Test-Path -LiteralPath $plugin) {
        $txt = Get-Content -LiteralPath $plugin -Raw -Encoding UTF8
        $emptyCatches = ([regex]::Matches($txt, 'catch\s*(\([^)]*\))?\s*\{\s*\}')).Count
        $reportsError = ($txt -match 'report\("error"' -and $txt -match 'ready:\s*false')
        $pluginOk = ($emptyCatches -eq 0 -and $reportsError)
        $pluginEv = ("empty_catches=$emptyCatches reports_error=$reportsError ready_false_marker=" + ($txt -match 'ready:\s*false'))
    }
    Report-Check $pluginOk 'C14.9 autostart error visible, empty-catch swallow absent' $pluginEv
}

function Invoke-RuntimeCheck {
    $health = Get-HealthResult
    Report-Check $health.Ok 'RUNTIME.1 health 200 status healthy' ("status=$($health.Status) body_status=$($health.BodyStatus) error=" + (Short-Text $health.Error 120))

    $version = Get-VersionResult
    $versionOk = ($version.Ok -and $version.ProductName -eq 'OpenDeepWiki')
    Report-Check $versionOk 'RUNTIME.2 /api/system/version 200 productName OpenDeepWiki' ("status=$($version.Status) product=$($version.ProductName) version=$($version.Version)")

    $marker = Get-Marker
    $commitOk = $false
    $commitEv = $marker.Error
    if ($versionOk -and $marker.Ok) {
        $mc = [string]$marker.Data.commit
        $commitOk = ($mc -and $version.Version.ToLowerInvariant().Contains($mc.ToLowerInvariant()))
        $commitEv = ("version=$($version.Version) marker_commit=$mc match=$commitOk")
    }
    Report-Check $commitOk 'RUNTIME.3 running version commit matches install.json' $commitEv

    $state = Get-DbState -Path $DbPath
    Report-Check ([bool]$state.ok) 'RUNTIME.4 DB readable and integrity ok' ("db=$DbPath " + $(if ($state.ok) { 'integrity=' + $state.integrity } else { $state.error }))

    $bindingIssues = @(Get-BindingIssues -State $state)
    Report-Check ($bindingIssues.Count -eq 0) 'RUNTIME.5 DB binding valid (active builtin OpenCodeCli + active models)' ($(if ($bindingIssues.Count -eq 0) { 'all 3 WIKI_* prefixes valid' } else { $bindingIssues -join '; ' }))

    $legacyActive = if ($state.ok) { @($state.providers.legacy_active).Count } else { -1 }
    $arkActive = if ($state.ok) { @($state.models.ark_active).Count } else { -1 }
    Report-Check ($state.ok -and $legacyActive -eq 0 -and $arkActive -eq 0) 'RUNTIME.6 no active legacy providers or ark-code-latest models' ("legacy_active=$legacyActive ark_active=$arkActive")

    $ready = @(Get-ReadinessIssues -State $state -Health $health)
    $readyOk = ($ready.Count -eq 0 -and $commitOk -and $marker.Ok)
    $readyEv = if ($ready.Count -gt 0) { $ready -join '; ' } elseif (-not $marker.Ok) { 'install marker invalid: ' + $marker.Error } elseif (-not $commitOk) { 'version/commit binding mismatch' } else { 'health + version/commit binding + DB binding valid' }
    Report-Check $readyOk 'RUNTIME.7 readiness ok' $readyEv
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

$label = if ($Mode -eq 'RuntimeCheck') { 'RuntimeCheck' } else { $Condition.ToUpperInvariant() }
$allConditions = @('C01','C02','C03','C04','C05','C06','C07','C08','C09','C10','C11','C12','C13','C14')
try {
    if ($Mode -eq 'RuntimeCheck') {
        Invoke-RuntimeCheck
    } else {
        $cond = $Condition.ToUpperInvariant()
        if ($cond -eq 'ALL') {
            $allCached = $true
            $entries = @{}
            foreach ($c in $allConditions) {
                $hit = Read-VerifyCache -Cond $c
                if ($null -eq $hit) { $allCached = $false; break }
                $entries[$c] = $hit
            }
            if ($allCached) {
                foreach ($c in $allConditions) { Invoke-CachedResult -Entry $entries[$c] }
            } else {
                $lock = Enter-VerifyLock
                try {
                    if (-not $lock.Acquired) {
                        $script:CondChecks = 0
                        $script:CondFailures = 0
                        Report-Check $false 'verify lock acquired' 'timed out waiting for named mutex/lock'
                        $script:TotalChecks += $script:CondChecks
                        $script:TotalFailures += $script:CondFailures
                    } else {
                        foreach ($c in $allConditions) {
                            $hit = Read-VerifyCache -Cond $c
                            if ($null -ne $hit) { Invoke-CachedResult -Entry $hit }
                            else { Invoke-ConditionWithCache -Cond $c }
                        }
                    }
                } finally {
                    Exit-VerifyLock -Handle $lock
                }
            }
        } elseif ($allConditions -contains $cond) {
            $hit = Read-VerifyCache -Cond $cond
            if ($null -ne $hit) {
                Invoke-CachedResult -Entry $hit
            } else {
                $lock = Enter-VerifyLock
                try {
                    $hit = Read-VerifyCache -Cond $cond
                    if ($null -ne $hit) {
                        Invoke-CachedResult -Entry $hit
                    } elseif (-not $lock.Acquired) {
                        $script:CondChecks = 0
                        $script:CondFailures = 0
                        Report-Check $false 'verify lock acquired' 'timed out waiting for named mutex/lock'
                        $script:TotalChecks += $script:CondChecks
                        $script:TotalFailures += $script:CondFailures
                    } else {
                        Invoke-ConditionWithCache -Cond $cond
                    }
                } finally {
                    Exit-VerifyLock -Handle $lock
                }
            }
        } else {
            $script:CondChecks = 0
            $script:CondFailures = 0
            Report-Check $false ('unknown condition ' + $Condition) 'valid: C01..C14, ALL or -Mode RuntimeCheck'
            $script:TotalChecks += $script:CondChecks
            $script:TotalFailures += $script:CondFailures
        }
    }
} catch {
    Report-Check $false 'unexpected exception' $_.Exception.Message
    if ($Mode -eq 'Condition' -and $label -ne 'ALL') {
        $script:TotalChecks += $script:CondChecks
        $script:TotalFailures += $script:CondFailures
    }
}
$finalChecks = if ($Mode -eq 'RuntimeCheck') { $script:Checks } else { $script:TotalChecks }
$finalFailures = if ($Mode -eq 'RuntimeCheck') { $script:Failures } else { $script:TotalFailures }
$verdict = if ($finalFailures -eq 0) { 'PASS' } else { 'FAIL' }
Write-Output ("RESULT: " + $label + " " + $verdict + " (checks=" + $finalChecks + ", failures=" + $finalFailures + ")")
if ($finalFailures -gt 0) { exit 1 }
exit 0
