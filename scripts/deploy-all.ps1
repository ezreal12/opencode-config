# scripts/deploy-all.ps1
# Single entry point for installing and updating every installable feature.
#
# The registry is scripts/deploy/manifest.json. This script does not know any
# feature by name: it enumerates the manifest, runs each entry, then verifies
# that every declared destination exists. A feature that is missing from the
# manifest cannot be deployed, and a declared destination that is absent after
# the run is reported as FAIL instead of being silently skipped.
#
# Usage:
#   .\scripts\deploy-all.ps1                     # all tiers, then verify
#   .\scripts\deploy-all.ps1 -Tier assets        # repo file sync only (no network)
#   .\scripts\deploy-all.ps1 -Tier assets,service
#   .\scripts\deploy-all.ps1 -Only experience-system,mirror-skills
#   .\scripts\deploy-all.ps1 -Skip opencode-fork
#   .\scripts\deploy-all.ps1 -DryRun             # plan + current gaps, no writes
#   .\scripts\deploy-all.ps1 -Verify             # audit only, no writes
#   .\scripts\deploy-all.ps1 -IncludeOptional    # also optional/parameterized features
#   .\scripts\deploy-all.ps1 -Json               # machine-readable report on stdout
#
# Report: .opencode/state/deploy/last-report.json (gitignored).
# Exit: 0 when every required feature verifies, 1 when any required gap remains.

[CmdletBinding()]
param(
    [string[]]$Tier = @("all"),
    [string[]]$Only = @(),
    [string[]]$Skip = @(),
    [switch]$DryRun,
    [switch]$Verify,
    [switch]$IncludeOptional,
    [switch]$Json
)

$ErrorActionPreference = "Continue"

$ScriptDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $ScriptDir
$ManifestPath = Join-Path $ScriptDir "deploy\manifest.json"
$ReportDir = Join-Path $RepoRoot ".opencode\state\deploy"
$ReportPath = Join-Path $ReportDir "last-report.json"
$TierOrder = @{ "assets" = 0; "skills" = 1; "tools" = 2; "service" = 3 }
$Stamps = Get-Date -Format "yyyyMMdd-HHmmss"

# Accept both -Only a,b and -Only a -Only b. -File binding keeps "a,b" as one string.
$Tier = @(@($Tier) | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$Only = @(@($Only) | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$Skip = @(@($Skip) | ForEach-Object { $_ -split "," } | ForEach-Object { $_.Trim() } | Where-Object { $_ })

function Write-Line {
    param([string]$Text, [string]$Color = "Gray")
    Write-Host $Text -ForegroundColor $Color
}

function Resolve-Token {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $Path }
    $p = $Path
    if ($p -eq "~") { return $HOME }
    if ($p.StartsWith("~/") -or $p.StartsWith("~\")) { $p = Join-Path $HOME $p.Substring(2) }
    $p = [Environment]::ExpandEnvironmentVariables($p)
    return $p
}

function Resolve-RepoPath {
    param([string]$Path)
    if ([string]::IsNullOrWhiteSpace($Path)) { return $Path }
    return (Join-Path $RepoRoot ($Path -replace "/", "\"))
}

function Test-Bin {
    param([string]$Name)
    if ([string]::IsNullOrWhiteSpace($Name)) { return $true }
    return [bool](Get-Command $Name -ErrorAction SilentlyContinue)
}

# Exclude patterns: "**/seg/**" matches seg as any path segment; "pre/**"
# matches a directory prefix; anything else matches the relative path or the
# file name.
function Test-Excluded {
    param([string]$Rel, [string[]]$Patterns)
    if (-not $Patterns) { return $false }
    $r = $Rel -replace "\\", "/"
    foreach ($raw in $Patterns) {
        if ([string]::IsNullOrWhiteSpace($raw)) { continue }
        $p = $raw -replace "\\", "/"
        if ($p -match '^\*\*/(.+?)/\*\*$') {
            $seg = $Matches[1]
            if (($r -split "/") -contains $seg) { return $true }
            if ($r.StartsWith($seg + "/")) { return $true }
            continue
        }
        if ($p -match '^(.+?)/\*\*$') {
            $pre = $Matches[1]
            if ($r -eq $pre -or $r.StartsWith($pre + "/")) { return $true }
            continue
        }
        if ($r -eq $p) { return $true }
        if ((Split-Path $r -Leaf) -eq $p) { return $true }
    }
    return $false
}

function Get-MirrorItems {
    param($Feature)
    $items = @()
    $m = $Feature.mirror
    $srcRoot = Resolve-RepoPath $m.source
    $dstRoot = Resolve-Token $m.dest
    if (-not (Test-Path -LiteralPath $srcRoot)) {
        return [pscustomobject]@{ error = "source missing: $srcRoot"; items = @(); dstRoot = $dstRoot }
    }
    $exclude = @($m.exclude | Where-Object { $_ })
    $include = @($m.include | Where-Object { $_ })
    $files = Get-ChildItem -LiteralPath $srcRoot -Recurse -File -ErrorAction SilentlyContinue
    foreach ($f in $files) {
        $rel = $f.FullName.Substring($srcRoot.Length).TrimStart("\")
        if (Test-Excluded $rel $exclude) { continue }
        if ($include.Count -gt 0) {
            $first = ($rel -split "\\")[0]
            if ($include -notcontains $first) { continue }
        }
        $items += [pscustomobject]@{
            rel = $rel
            src = $f.FullName
            dst = (Join-Path $dstRoot $rel)
        }
    }
    return [pscustomobject]@{ error = $null; items = $items; dstRoot = $dstRoot; include = $include }
}

function Sync-Mirror {
    param($Feature)
    $plan = Get-MirrorItems $Feature
    $result = [pscustomobject]@{
        id = $Feature.id
        tier = $Feature.tier
        kind = "mirror"
        status = "PASS"
        detail = ""
        missing = @()
        differs = @()
        copied = @()
        extra = @()
    }
    if ($plan.error) {
        $result.status = "FAIL"
        $result.detail = $plan.error
        return $result
    }
    foreach ($item in $plan.items) {
        $exists = Test-Path -LiteralPath $item.dst -PathType Leaf
        if (-not $exists) {
            $result.missing += $item.rel
            if (-not $DryRun) {
                $parent = Split-Path -Parent $item.dst
                if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
                Copy-Item -LiteralPath $item.src -Destination $item.dst -Force
                $result.copied += $item.rel
            }
            continue
        }
        $h1 = (Get-FileHash -LiteralPath $item.src -Algorithm SHA256).Hash
        $h2 = (Get-FileHash -LiteralPath $item.dst -Algorithm SHA256).Hash
        if ($h1 -ne $h2) {
            $result.differs += $item.rel
            if (-not $DryRun) {
                Copy-Item -LiteralPath $item.src -Destination $item.dst -Force
                $result.copied += $item.rel
            }
        }
    }
    if ($plan.include.Count -gt 0 -and (Test-Path -LiteralPath $plan.dstRoot)) {
        $srcNames = @{}
        foreach ($item in $plan.items) { $srcNames[$item.rel] = $true }
        foreach ($f in (Get-ChildItem -LiteralPath $plan.dstRoot -File -ErrorAction SilentlyContinue)) {
            if (-not $srcNames.ContainsKey($f.Name)) { $result.extra += $f.Name }
        }
    }
    if ($DryRun) {
        if ($result.missing.Count -gt 0 -or $result.differs.Count -gt 0) { $result.status = "PLAN" }
        $result.detail = "plan: $($result.missing.Count) missing, $($result.differs.Count) differ, $($plan.items.Count) tracked"
    } else {
        $result.detail = "synced $($result.copied.Count) of $($plan.items.Count) file(s)"
        if ($result.extra.Count -gt 0) { $result.detail += "; extra in dest: $($result.extra -join ', ')" }
    }
    return $result
}

function Invoke-Child {
    param(
        [string]$FilePath,
        [string[]]$Arguments,
        [int]$TimeoutSec,
        [string]$Tag
    )
    $stdin = Join-Path $env:TEMP ("deploy-" + $Tag + "-" + $Stamps + ".stdin")
    Set-Content -LiteralPath $stdin -Value "" -Encoding ASCII -NoNewline
    $out = Join-Path $env:TEMP ("deploy-" + $Tag + "-" + $Stamps + ".out.log")
    $err = Join-Path $env:TEMP ("deploy-" + $Tag + "-" + $Stamps + ".err.log")
    $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ('"' + $FilePath + '"'))
    foreach ($a in $Arguments) { if (-not [string]::IsNullOrWhiteSpace($a)) { $argList += $a } }
    try {
        # Redirect stdin from an empty file: a runner that starts a detached
        # daemon (experience service) must not let that daemon inherit our
        # stdin/stdout and keep the caller's pipe open forever.
        $p = Start-Process -FilePath "powershell.exe" -ArgumentList $argList -PassThru `
            -WindowStyle Hidden -RedirectStandardInput $stdin -RedirectStandardOutput $out -RedirectStandardError $err
    } catch {
        return [pscustomobject]@{ exit = -1; out = $out; err = $err; timeout = $false; error = "$_" }
    }
    $p | Wait-Process -Timeout $TimeoutSec -ErrorAction SilentlyContinue
    $timedOut = -not $p.HasExited
    if ($timedOut) {
        try { $p.Kill() } catch {}
    }
    return [pscustomobject]@{
        exit = $(if ($timedOut) { -2 } else { $p.ExitCode })
        out = $out
        err = $err
        timeout = $timedOut
        error = $null
    }
}

function Get-LogTail {
    param([string]$Path, [int]$Lines = 6)
    if (-not (Test-Path -LiteralPath $Path)) { return "" }
    $tail = Get-Content -LiteralPath $Path -Tail $Lines -ErrorAction SilentlyContinue
    if (-not $tail) { return "" }
    return (($tail -join " | ") -replace "\s+", " ").Trim()
}

function Test-Provide {
    param($Provide)
    $raw = Resolve-Token $Provide.path
    $kind = $Provide.kind
    if ($raw -match '[\*\?]') {
        $hits = @(Get-ChildItem -Path $raw -ErrorAction SilentlyContinue)
        return ($hits.Count -gt 0)
    }
    if ($kind -eq "dir") {
        if ($raw.EndsWith("\") -or $raw.EndsWith("/")) { $raw = $raw.TrimEnd("\", "/") }
        return (Test-Path -LiteralPath $raw -PathType Container)
    }
    return (Test-Path -LiteralPath $raw -PathType Leaf)
}

function Invoke-CommandCheck {
    param([string]$Command, [int]$ExpectExit, [int]$TimeoutSec = 120, [string]$Tag)
    $scriptPath = Join-Path $env:TEMP ("deploy-check-" + $Tag + "-" + $Stamps + ".ps1")
    Set-Content -LiteralPath $scriptPath -Value $Command -Encoding UTF8
    $r = Invoke-Child -FilePath $scriptPath -Arguments @() -TimeoutSec $TimeoutSec -Tag ("check-" + $Tag)
    $ok = ($r.exit -eq $ExpectExit)
    return [pscustomobject]@{ ok = $ok; exit = $r.exit; timeout = $r.timeout; tail = (Get-LogTail $r.err 4) }
}

function Invoke-Runner {
    param($Feature)
    $result = [pscustomobject]@{
        id = $Feature.id
        tier = $Feature.tier
        kind = "runner"
        status = "PASS"
        detail = ""
        exit = 0
        missing = @()
        differs = @()
        copied = @()
        extra = @()
    }
    $ps1 = $Feature.runner.ps1
    if ([string]::IsNullOrWhiteSpace($ps1)) {
        $result.status = "SKIP"
        $result.detail = "no ps1 runner declared"
        return $result
    }
    $path = Resolve-RepoPath $ps1
    if (-not (Test-Path -LiteralPath $path)) {
        $result.status = "FAIL"
        $result.detail = "runner not found: $path"
        return $result
    }
    $missingBins = @()
    foreach ($b in @($Feature.requires.bins)) { if (-not (Test-Bin $b)) { $missingBins += $b } }
    if ($missingBins.Count -gt 0) {
        $result.status = "SKIP"
        $result.detail = "missing prerequisite: $($missingBins -join ', ')"
        return $result
    }
    if ($DryRun) {
        $cmd = "powershell -NoProfile -ExecutionPolicy Bypass -File `"$path`""
        foreach ($a in @($Feature.runner.ps1Args)) { if ($a) { $cmd += " " + $a } }
        $result.status = "PLAN"
        $result.detail = $cmd
        return $result
    }
    $timeout = 1800
    if ($Feature.runner.timeoutSec) { $timeout = [int]$Feature.runner.timeoutSec }
    $r = Invoke-Child -FilePath $path -Arguments @($Feature.runner.ps1Args) -TimeoutSec $timeout -Tag $Feature.id
    $result.exit = $r.exit
    if ($r.error) {
        $result.status = "FAIL"
        $result.detail = "spawn failed: $($r.error)"
        return $result
    }
    if ($r.timeout) {
        $result.status = "FAIL"
        $result.detail = "timeout after ${timeout}s"
        return $result
    }
    if ($r.exit -ne 0) {
        $result.status = "FAIL"
        $tail = Get-LogTail $r.err 6
        if (-not $tail) { $tail = Get-LogTail $r.out 6 }
        $result.detail = "exit $($r.exit): $tail"
        return $result
    }
    $result.detail = "exit 0"
    return $result
}

function Test-Feature {
    param($Feature, [string]$Mode)
    $result = [pscustomobject]@{
        id = $Feature.id
        tier = $Feature.tier
        kind = $Feature.kind
        status = "PASS"
        detail = ""
        missing = @()
        differs = @()
        copied = @()
        extra = @()
        warnings = @()
    }
    if ($Feature.kind -eq "mirror") {
        if ($Mode -eq "verify") {
            $plan = Get-MirrorItems $Feature
            if ($plan.error) { $result.status = "FAIL"; $result.detail = $plan.error; return $result }
            foreach ($item in $plan.items) {
                if (-not (Test-Path -LiteralPath $item.dst -PathType Leaf)) { $result.missing += $item.rel; continue }
                $h1 = (Get-FileHash -LiteralPath $item.src -Algorithm SHA256).Hash
                $h2 = (Get-FileHash -LiteralPath $item.dst -Algorithm SHA256).Hash
                if ($h1 -ne $h2) { $result.differs += $item.rel }
            }
            if ($result.missing.Count -gt 0 -or $result.differs.Count -gt 0) { $result.status = "FAIL" }
            $result.detail = "$($result.missing.Count) missing, $($result.differs.Count) differ, $($plan.items.Count) tracked"
            return $result
        }
        return (Sync-Mirror $Feature)
    }
    foreach ($pv in @($Feature.provides)) {
        if (-not (Test-Provide $pv)) { $result.missing += $pv.path }
    }
    if ($Feature.verifyCommand) {
        $expect = 0
        if ($null -ne $Feature.verifyCommand.expectExit) { $expect = [int]$Feature.verifyCommand.expectExit }
        $c = Invoke-CommandCheck -Command $Feature.verifyCommand.ps1 -ExpectExit $expect -Tag $Feature.id
        if (-not $c.ok) { $result.missing += "verifyCommand: exit $($c.exit) (expected $expect) $($c.tail)" }
    }
    if ($Feature.runtimeCheck -and $Mode -eq "verify") {
        $c = Invoke-CommandCheck -Command $Feature.runtimeCheck.ps1 -ExpectExit 0 -Tag ($Feature.id + "-runtime")
        if (-not $c.ok) {
            $sev = $Feature.runtimeCheck.severity
            if ($sev -eq "warn") { $result.warnings += ("runtime: " + $Feature.runtimeCheck.hint) }
            else { $result.missing += ("runtime check failed: " + $Feature.runtimeCheck.hint) }
        }
    }
    if ($result.missing.Count -gt 0) { $result.status = "FAIL" }
    $result.detail = "$($result.missing.Count) required item(s) missing"
    return $result
}

# ---------------------------------------------------------------- load manifest
if (-not (Test-Path -LiteralPath $ManifestPath)) {
    Write-Line "FATAL: manifest not found: $ManifestPath" "Red"
    exit 1
}
try {
    $manifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
} catch {
    Write-Line "FATAL: manifest is not valid JSON: $_" "Red"
    exit 1
}
$all = @($manifest.features)
if ($all.Count -eq 0) {
    Write-Line "FATAL: manifest has no features" "Red"
    exit 1
}

# ---------------------------------------------------------------- selection
$selected = @()
if ($Only.Count -gt 0) {
    foreach ($f in $all) {
        if ($Only -contains $f.id) { $selected += $f }
    }
    foreach ($wanted in $Only) {
        if (-not ($all | Where-Object { $_.id -eq $wanted })) {
            Write-Line "WARN: unknown feature id in -Only: $wanted" "Yellow"
        }
    }
} else {
    $tiers = @($Tier)
    $useAll = ($tiers -contains "all") -or ($tiers.Count -eq 0)
    foreach ($f in $all) {
        if (-not $useAll -and ($tiers -notcontains $f.tier)) { continue }
        if ($f.optional -and -not $IncludeOptional) { continue }
        if ($f.requiresParams -and -not $IncludeOptional) { continue }
        $selected += $f
    }
}
$selected = @($selected | Where-Object { $Skip -notcontains $_.id })
$order = 0
foreach ($f in $selected) { Add-Member -InputObject $f -NotePropertyName _order -NotePropertyValue $order -Force; $order++ }
$selected = @($selected | Sort-Object @{ Expression = { $TierOrder[$_.tier] } }, @{ Expression = { $_._order } })

if ($selected.Count -eq 0) {
    Write-Line "FATAL: selection is empty (check -Tier/-Only/-Skip). Refusing to report success for zero features." "Red"
    exit 1
}

$mode = "apply"
if ($Verify) { $mode = "verify" }
elseif ($DryRun) { $mode = "dry" }

# ---------------------------------------------------------------- banner
if (-not $Json) {
    Write-Line ""
    Write-Line "==================================================" "Cyan"
    Write-Line "  deploy-all ($mode)  features=$($selected.Count)  repo=$RepoRoot" "Cyan"
    Write-Line "==================================================" "Cyan"
    Write-Line ""
}

$results = @()
foreach ($f in $selected) {
    $label = "[{0}] {1} ({2})" -f $f.tier, $f.id, $f.kind
    if ($mode -eq "apply") {
        if (-not $Json) { Write-Line ("--- " + $label + " :: " + $f.purpose) "Magenta" }
        if ($f.kind -eq "mirror") {
            $run = Sync-Mirror $f
        } else {
            $run = Invoke-Runner $f
        }
        if (-not $Json) {
            $color = "Gray"
            if ($run.status -eq "FAIL") { $color = "Red" }
            elseif ($run.status -eq "SKIP") { $color = "Yellow" }
            Write-Line ("    run: {0} {1}" -f $run.status, $run.detail) $color
        }
        $ver = Test-Feature $f "verify"
        $ver.kind = $f.kind
        $ver.detail = "run=" + $run.status + "; verify=" + $ver.detail
        if ($run.status -eq "FAIL" -and $ver.status -ne "FAIL") { $ver.status = "FAIL" }
        $results += $ver
    } else {
        if (-not $Json) { Write-Line ("--- " + $label + " :: " + $f.purpose) "Magenta" }
        $ver = Test-Feature $f $mode
        $results += $ver
    }
    $last = $results[$results.Count - 1]
    if (-not $Json) {
        $color = "Green"
        if ($last.status -eq "FAIL") { $color = "Red" }
        elseif ($last.status -eq "PLAN" -or $last.status -eq "SKIP") { $color = "Yellow" }
        Write-Line ("    {0}: {1}" -f $last.status, $last.detail) $color
        if ($last.missing.Count -gt 0) {
            $show = @($last.missing | Select-Object -First 10)
            Write-Line ("      missing: " + ($show -join ", ")) "Red"
            if ($last.missing.Count -gt 10) { Write-Line ("      ... and " + ($last.missing.Count - 10) + " more") "Red" }
        }
        if ($last.warnings -and $last.warnings.Count -gt 0) {
            Write-Line ("      warn: " + ($last.warnings -join " | ")) "Yellow"
        }
    }
}

# ---------------------------------------------------------------- summary
$countPass = @($results | Where-Object { $_.status -eq "PASS" }).Count
$countFail = @($results | Where-Object { $_.status -eq "FAIL" }).Count
$countSkip = @($results | Where-Object { $_.status -eq "SKIP" -or $_.status -eq "PLAN" }).Count
$warnCount = 0
foreach ($r in $results) { $warnCount += @($r.warnings).Count }

$gaps = @()
foreach ($r in $results) {
    foreach ($m in @($r.missing)) {
        $gaps += [pscustomobject]@{ feature = $r.id; tier = $r.tier
            kind = $(if ($r.kind) { $r.kind } else { "unknown" }); path = $m }
    }
}

$report = [pscustomobject]@{
    timestamp = (Get-Date).ToString("o")
    mode = $mode
    repoRoot = $RepoRoot
    manifest = $ManifestPath
    summary = [pscustomobject]@{ pass = $countPass; fail = $countFail; skip = $countSkip; warn = $warnCount; total = $results.Count }
    features = $results
    gaps = $gaps
}

if (-not (Test-Path -LiteralPath $ReportDir)) { New-Item -ItemType Directory -Path $ReportDir -Force | Out-Null }
$report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ReportPath -Encoding UTF8

if ($Json) {
    $report | ConvertTo-Json -Depth 8
} else {
    Write-Line ""
    Write-Line "==================================================" "Cyan"
    Write-Line ("  SUMMARY  PASS={0}  FAIL={1}  SKIP/PLAN={2}  WARN={3}  (total {4})" -f $countPass, $countFail, $countSkip, $warnCount, $results.Count) $(if ($countFail -gt 0) { "Red" } else { "Green" })
    Write-Line ("  report: " + $ReportPath) "Gray"
    Write-Line "==================================================" "Cyan"
    if ($countFail -gt 0) {
        Write-Line ""
        Write-Line "  Incomplete deployment. Gaps:" "Red"
        foreach ($g in ($gaps | Select-Object -First 30)) {
            Write-Line ("    [" + $g.feature + "/" + $g.tier + "] " + $g.path) "Red"
        }
        if ($gaps.Count -gt 30) { Write-Line ("    ... and " + ($gaps.Count - 30) + " more") "Red" }
        Write-Line ""
        Write-Line "  Do not report the install/update as complete while FAIL > 0." "Red"
    } else {
        Write-Line ""
        Write-Line "  Every declared destination is present." "Green"
        Write-Line "  Restart the OpenCode TUI to load new agents, plugins and skills." "Green"
    }
}

if ($countFail -gt 0) { exit 1 }
exit 0
