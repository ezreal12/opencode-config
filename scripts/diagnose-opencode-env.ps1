# scripts/diagnose-opencode-env.ps1
# ────────────────────────────────────────────────────────────────────
# Verify OpenCode environment state from a foreign working directory.
#
# Why this exists:
#   Previously, when diagnosing "why isn't /conductor working?", an LLM
#   agent reached the wrong conclusion twice by misreading a 700-line
#   `opencode debug config` dump. The fix is to take the human (and the
#   LLM) out of the loop: this script extracts the truth into a small,
#   machine-readable JSON blob so callers can reason about it directly.
#
# What it checks (read-only, no config changes):
#   1. plugin list                (does "oh-my-openagent" exist?)
#   2. tools.task_* / tools.teammate (are team_* tools registered?)
#   3. team_mode.enabled in ~/.omo/omo.jsonc   (user config)
#   4. team_mode.enabled in <project>/.omo/omo.jsonc   (project override, if any)
#   5. defaults: default_agent, model
#   6. .omo/teams/<name>/config.json  (is a team spec available?)
#   7. permissions.task allowlist   (which subagents can be called?)
#
# Usage:
#   .\scripts\diagnose-opencode-env.ps1                       # print JSON to stdout
#   .\scripts\diagnose-opencode-env.ps1 -OutputPath foo.json  # also save to file
#   .\scripts\diagnose-opencode-env.ps1 -TeamName my-team     # check a specific team spec
#   .\scripts\diagnose-opencode-env.ps1 -Cwd "C:\path\to\dir" # simulate from another dir
#
# Exit codes:
#   0  - all checks OK
#   1  - at least one CRITICAL check failed (e.g. plugin missing)
#   2  - one or more WARNING-level issues (e.g. team_mode off but plugin on)
#
# JSON schema (stable; consumer code can rely on it):
#   {
#     "schema_version": "1.0",
#     "checked_at": "<ISO-8601 UTC>",
#     "cwd": "<path>",
#     "global_opencode_config": { "path": "...", "exists": true, "errors": [] },
#     "global_omo_config":      { "path": "...", "exists": true, "team_mode_enabled": true,
#                                 "team_mode_present": true },
#     "project_omo_config":     { "path": "...", "exists": false },
#     "opencode_debug":         { "ran": true, "plugin_in_global": ["oh-my-openagent", ...],
#                                 "tools_task_enabled": false, "tools_teammate_enabled": false,
#                                 "default_agent": "OpenCode-Builder",
#                                 "model": "(unset)",
#                                 "permission_task_allow": ["verifier", ...] },
#     "team_spec":              { "name": "adversarial-team",
#                                 "project_path": "<project>/.omo/teams/.../config.json",
#                                 "user_path": "<home>/.omo/teams/.../config.json",
#                                 "project_exists": true, "user_exists": false,
#                                 "valid_json": true, "member_count": 4 },
#     "checks": [
#       { "id": "plugin.oh-my-openagent.registered", "severity": "critical", "pass": true,  "detail": "..." },
#       ...
#     ]
#   }

[CmdletBinding()]
param(
    [string]$OutputPath,
    [string]$TeamName = "adversarial-team",
    [string]$Cwd
)

$ErrorActionPreference = "Stop"

# Resolve user home + project root (default = repo root containing scripts/)
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$UserConfigDir = Join-Path $UserHome ".config\opencode"
$UserOmoDir = Join-Path $UserHome ".omo"
$UserOpencodeConfig = Join-Path $UserConfigDir "opencode.jsonc"
$UserOmoConfig = Join-Path $UserOmoDir "omo.jsonc"

$ProjectRoot = $Cwd
if (-not $ProjectRoot) {
    # Default: assume script lives in <project>/scripts/
    $ProjectRoot = Split-Path -Parent $PSScriptRoot
}
$ProjectOmoConfig = Join-Path (Join-Path $ProjectRoot ".omo") "omo.jsonc"
$ProjectTeamSpecDir = Join-Path (Join-Path (Join-Path $ProjectRoot ".omo") "teams") $TeamName
$ProjectTeamSpec = Join-Path $ProjectTeamSpecDir "config.json"
$UserTeamSpecDir = Join-Path (Join-Path $UserOmoDir "teams") $TeamName
$UserTeamSpec = Join-Path $UserTeamSpecDir "config.json"

# ────────────────────────────────────────────────────────────────────
# Helpers
# ────────────────────────────────────────────────────────────────────

function Read-JsoncValue {
    # Extract the value of the FIRST occurrence of `"<key>"` in a jsonc file.
    # Handles nested objects/arrays; returns a JSON string (use ConvertFrom-Json)
    # or $null if not found. This is intentionally tolerant of comments and
    # trailing commas — it just looks for the key.
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][string]$Key
    )
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $content = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    # Match "key" followed by optional whitespace and colon.
    # Capture from that point to the matching closing brace/bracket, respecting nesting.
    $pattern = '"' + [regex]::Escape($Key) + '"\s*:\s*'
    $m = [regex]::Match($content, $pattern)
    if (-not $m.Success) { return $null }
    $startIndex = $m.Index + $m.Length
    $depth = 0
    $inString = $false
    $escapeNext = $false
    $n = $content.Length
    for ($i = $startIndex; $i -lt $n; $i++) {
        $c = $content[$i]
        if ($escapeNext) { $escapeNext = $false; continue }
        if ($c -eq '\') { $escapeNext = $true; continue }
        if ($c -eq '"') { $inString = -not $inString; continue }
        if (-not $inString) {
            if ($c -eq '{' -or $c -eq '[') { $depth++ }
            elseif ($c -eq '}' -or $c -eq ']') {
                $depth--
                if ($depth -lt 0) {
                    return $content.Substring($startIndex, $i - $startIndex + 1)
                }
            }
            # Treat comma at top depth as terminator for non-container values
            if ($depth -eq 0 -and $c -eq ',') {
                return $content.Substring($startIndex, $i - $startIndex).Trim()
            }
        }
    }
    # No closing at depth 0 within file — return rest trimmed
    return $content.Substring($startIndex).Trim()
}

function Get-BooleanStringValue {
    # Returns $true/$false from a JSON-ish string ("true"/"false"),
    # or $null if neither. Tolerates surrounding whitespace/quotes.
    param([string]$Raw)
    if ($null -eq $Raw) { return $null }
    $t = $Raw.Trim().TrimEnd(',')
    if ($t -match '^"?(true|false)"?$') {
        return ($Matches[1] -eq 'true')
    }
    return $null
}

# ────────────────────────────────────────────────────────────────────
# Run `opencode debug config` and stash the JSON dump
# ────────────────────────────────────────────────────────────────────

$debugRawPath = [System.IO.Path]::GetTempFileName()
$debugStderrPath = [System.IO.Path]::GetTempFileName()
$ranDebug = $false
$debugError = $null

try {
    Push-Location $ProjectRoot
    # Suppress "opencode: ??? ..." noise from stderr by routing to file.
    # We discard the verbose config dump once we've extracted the bits we need.
    # Use direct invocation (& "opencode") rather than Start-Process — Start-Process
    # goes through CreateProcess which on Windows resolves "opencode" via PATHEXT
    # search and can hand back "%1 is not a valid Win32 application" when the
    # `.cmd` shim mismatches a redirected stdio. Direct &-invocation uses the same
    # resolution the user gets in their shell and works with redirects.
    $opencodeExe = (Get-Command "opencode" -ErrorAction Stop).Source
    $outputLines = & $opencodeExe debug config 2>&1
    $debugExit = $LASTEXITCODE
    [System.IO.File]::WriteAllText($debugRawPath, ($outputLines | Out-String), [System.Text.UTF8Encoding]::new($false))
    $ranDebug = ($debugExit -eq 0)
    if (-not $ranDebug) {
        $debugError = "opencode debug config exited with code $debugExit (output $((Get-Item $debugRawPath).Length) bytes)"
    }
        -NoNewWindow -PassThru -RedirectStandardOutput $debugRawPath `
        -RedirectStandardError $debugStderrPath -Wait
    $ranDebug = ($proc.ExitCode -eq 0)
    if (-not $ranDebug) {
        $debugError = "opencode debug config exited with code $($proc.ExitCode)"
    }
}
catch {
    $debugError = "opencode debug config failed: $_"
}
finally {
    Pop-Location
}

$debugContent = ""
if ($ranDebug -and (Test-Path $debugRawPath)) {
    $debugContent = Get-Content -LiteralPath $debugRawPath -Raw -Encoding UTF8
}

# ────────────────────────────────────────────────────────────────────
# Extract values from `opencode debug config` JSON dump via regex
# (the dump is large and has comments-quoted strings; we only need a
# handful of keys)
# ────────────────────────────────────────────────────────────────────

function Get-DumpString {
    param([string]$Content, [string]$Key)
    # Find "key": "...value..." with escape handling, single-line values.
    # Returns the string content (unescaped — leave that to the caller if needed).
    $pattern = '"' + [regex]::Escape($Key) + '"\s*:\s*"((?:\\.|[^"\\])*)"'
    $m = [regex]::Match($Content, $pattern)
    if ($m.Success) { return $m.Groups[1].Value }
    return $null
}

function Get-DumpBool {
    param([string]$Content, [string]$Key)
    $pattern = '"' + [regex]::Escape($Key) + '"\s*:\s*(true|false)'
    $m = [regex]::Match($Content, $pattern)
    if ($m.Success) { return [bool]::Parse($m.Groups[1].Value) }
    return $null
}

function Get-DumpStringArray {
    param([string]$Content, [string]$Key)
    # Find "key": [ ... ] and return the bracketed portion
    $pattern = '"' + [regex]::Escape($Key) + '"\s*:\s*\['
    $m = [regex]::Match($Content, $pattern)
    if (-not $m.Success) { return @() }
    $start = $m.Index + $m.Length - 1  # position of '['
    $depth = 0
    $inString = $false
    $escapeNext = $false
    $n = $Content.Length
    for ($i = $start; $i -lt $n; $i++) {
        $c = $Content[$i]
        if ($escapeNext) { $escapeNext = $false; continue }
        if ($c -eq '\') { $escapeNext = $true; continue }
        if ($c -eq '"') { $inString = -not $inString; continue }
        if (-not $inString) {
            if ($c -eq '[') { $depth++ }
            elseif ($c -eq ']') {
                $depth--
                if ($depth -eq 0) {
                    $arr = $Content.Substring($start + 1, $i - $start - 1)
                    $items = [regex]::Matches($arr, '"(?:\\.|[^"\\])*"') | ForEach-Object { $_.Value.Trim('"') }
                    return $items
                }
            }
        }
    }
    return @()
}

$pluginRegistered = @()
$toolsTaskEnabled = $false
$toolsTeammateEnabled = $false
$defaultAgent = $null
$model = $null
$permissionTaskAllow = @()

if ($ranDebug) {
    $pluginRegistered = Get-DumpStringArray -Content $debugContent -Key "plugin"
    $toolsTaskEnabled = [bool](Get-DumpString -Content $debugContent -Key "task_*")  # may be null
    # The OpenCode debug dump's `tools` block exposes each entry as `{ "name": false }` for
    # disabled / `{ "name": true }` for enabled — but in recent versions it just lists keys.
    # Match `"name": false|true` inside the `"tools"` object.
    $toolsBlock = [regex]::Match($debugContent, '"tools"\s*:\s*\{([^}]*)\}')
    if ($toolsBlock.Success) {
        $tb = $toolsBlock.Groups[1].Value
        $taskFalse = [regex]::IsMatch($tb, '"task_\*"\s*:\s*false')
        $taskTrue  = [regex]::IsMatch($tb, '"task_\*"\s*:\s*true')
        $toolsTaskEnabled = if ($taskTrue) { $true } elseif ($taskFalse) { $false } else { $null }
        $tmFalse = [regex]::IsMatch($tb, '"teammate"\s*:\s*false')
        $tmTrue  = [regex]::IsMatch($tb, '"teammate"\s*:\s*true')
        $toolsTeammateEnabled = if ($tmTrue) { $true } elseif ($tmFalse) { $false } else { $null }
    }

    $defaultAgent = Get-DumpString -Content $debugContent -Key "default_agent"
    $model = Get-DumpString -Content $debugContent -Key "model"
    $permissionTaskAllow = Get-DumpStringArray -Content $debugContent -Key "task"
    # The "task" key matched may grab the wrong thing (e.g. one of many subagent names).
    # Filter to just short names that look like subagent ids.
    $permissionTaskAllow = @($permissionTaskAllow | Where-Object { $_ -match '^[a-z_-]+$' -and $_.Length -le 40 })
}

# ────────────────────────────────────────────────────────────────────
# Extract team_mode.enabled from omO configs
# ────────────────────────────────────────────────────────────────────

function Test-OmoTeamMode {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{ exists = $false; present = $false; enabled = $null }
    }
    $raw = Read-JsoncValue -Path $Path -Key "team_mode"
    if ($null -eq $raw) {
        return [pscustomobject]@{ exists = $true; present = $false; enabled = $null }
    }
    $enabledRaw = Read-JsoncValue -Path $Path -Key "enabled"
    # But we need the team_mode.enabled nested value — re-parse the raw.
    $enabled = $null
    $m = [regex]::Match($raw, '"enabled"\s*:\s*(true|false)')
    if ($m.Success) { $enabled = [bool]::Parse($m.Groups[1].Value) }
    return [pscustomobject]@{ exists = $true; present = $true; enabled = $enabled }
}

$userOmoTeam = Test-OmoTeamMode -Path $UserOmoConfig
$projectOmoTeam = Test-OmoTeamMode -Path $ProjectOmoConfig

# ────────────────────────────────────────────────────────────────────
# Check team spec
# ────────────────────────────────────────────────────────────────────

function Get-TeamSpecInfo {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) {
        return [pscustomobject]@{
            exists = $false
            valid_json = $false
            member_count = 0
            bytes = 0
        }
    }
    $bytes = (Get-Item -LiteralPath $Path).Length
    $content = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
    try {
        # Strip // and /* */ comments for JSON.parse tolerance
        $clean = $content -replace '(?m)^\s*//.*$', ''
        $clean = [regex]::Replace($clean, '/\*.*?\*/', '', 'Singleline')
        $obj = $clean | ConvertFrom-Json -ErrorAction Stop
        $memberCount = 0
        if ($obj.PSObject.Properties.Name -contains 'members') {
            $memberCount = @($obj.members).Count
        }
        return [pscustomobject]@{
            exists = $true
            valid_json = $true
            member_count = $memberCount
            bytes = $bytes
        }
    }
    catch {
        return [pscustomobject]@{
            exists = $true
            valid_json = $false
            member_count = 0
            bytes = $bytes
            parse_error = $_.Exception.Message
        }
    }
}

$projectTeam = Get-TeamSpecInfo -Path $ProjectTeamSpec
$userTeam = Get-TeamSpecInfo -Path $UserTeamSpec

# ────────────────────────────────────────────────────────────────────
# Build checks (severity: critical | warning | info)
# ────────────────────────────────────────────────────────────────────

$checks = @()

# 1. oh-my-openagent plugin in global config (where the dump says it is)
$pluginInGlobal = @($pluginRegistered | Where-Object { $_ -eq "oh-my-openagent" -or $_ -like "oh-my-openagent@*" }).Count -gt 0
$checks += [pscustomobject]@{
    id = "plugin.oh-my-openagent.loaded"
    severity = "critical"
    pass = $pluginInGlobal
    detail = if ($pluginInGlobal) { "oh-my-openagent in loaded plugin list" } else { "oh-my-openagent NOT in loaded plugin list. OpenCode TUI cannot register omO agents or team_mode tools." }
}

# 2. team_mode enabled (project overrides user)
$effectiveTeamMode = $null
if ($projectOmoTeam.present) { $effectiveTeamMode = $projectOmoTeam.enabled }
elseif ($userOmoTeam.present) { $effectiveTeamMode = $userOmoTeam.enabled }
$checks += [pscustomobject]@{
    id = "team_mode.enabled"
    severity = "critical"
    pass = ($effectiveTeamMode -eq $true)
    detail = if ($null -eq $effectiveTeamMode) { "team_mode key not set in any omO config (default false)" }
             elseif ($effectiveTeamMode) { "team_mode.enabled = true" }
             else { "team_mode.enabled = false. team_* tools will NOT be registered." }
}

# 3. tools.task_* and tools.teammate in dump (this is what users actually see in TUI)
if ($ranDebug) {
    $checks += [pscustomobject]@{
        id = "tools.task_*.enabled_in_session"
        severity = "info"
        pass = ($toolsTaskEnabled -eq $true)
        detail = if ($null -eq $toolsTaskEnabled) { "tools.task_* key absent from debug dump (not relevant to this OpenCode build)" }
                 elseif ($toolsTaskEnabled) { "task_* tools currently enabled in this session" }
                 else { "task_* tools DISABLED in config dump — omO applyToolConfig sets tools.task_*=false by design" }
    }
    $checks += [pscustomobject]@{
        id = "tools.teammate.enabled_in_session"
        severity = "info"
        pass = ($toolsTeammateEnabled -eq $true)
        detail = if ($null -eq $toolsTeammateEnabled) { "tools.teammate key absent (not relevant)" }
                 elseif ($toolsTeammateEnabled) { "teammate tool currently enabled in this session" }
                 else { "teammate tool DISABLED in config dump — omO applyToolConfig sets tools.teammate=false by design" }
    }
}

# 4. Team spec exists somewhere
$teamAnywhere = $projectTeam.exists -or $userTeam.exists
$checks += [pscustomobject]@{
    id = "team_spec.available"
    severity = "warning"
    pass = $teamAnywhere
    detail = if ($projectTeam.exists -and $userTeam.exists) { "team spec present at BOTH project AND user locations (project wins, user copy is redundant)" }
             elseif ($projectTeam.exists) { "team spec present at PROJECT location only — works when cwd is inside project" }
             elseif ($userTeam.exists) { "team spec present at USER location only — works from any cwd" }
             else { "team spec NOT FOUND at project or user location" }
}

# 5. team spec valid
if ($teamAnywhere) {
    $validTeam = ($projectTeam.valid_json -and $projectTeam.exists) -or ($userTeam.valid_json -and $userTeam.exists)
    $checks += [pscustomobject]@{
        id = "team_spec.valid_json"
        severity = "warning"
        pass = [bool]$validTeam
        detail = "valid_json: project=$($projectTeam.valid_json) user=$($userTeam.valid_json)"
    }
}

# 6. default_agent sanity (must not be the deprecated "build")
if ($ranDebug -and $defaultAgent) {
    $checks += [pscustomobject]@{
        id = "default_agent.sensible"
        severity = "info"
        pass = ($defaultAgent -ne "build")
        detail = "default_agent = $defaultAgent (the string 'build' is rejected as 'is a subagent' after omO v4 installation)"
    }
}

# 7. mnm-force plugin wiring (L1 enforcement) - 2026-10-03 added
$mnmForcePluginPath = Join-Path (Split-Path -Parent $PSScriptRoot) ".opencode/plugins/mnm-force/index.js"
$mnmForcePluginExists = Test-Path -LiteralPath $mnmForcePluginPath
$mnmForceInConfig = $false
$projectOpencodeConfig = Join-Path (Split-Path -Parent $PSScriptRoot) "opencode.jsonc"
if (Test-Path -LiteralPath $projectOpencodeConfig) {
    $cfgText = Get-Content -LiteralPath $projectOpencodeConfig -Raw
    $cfgNoComments = ($cfgText -split "`n" | Where-Object { $_ -notmatch '^\s*//' }) -join "`n"
    $mnmForceInConfig = $cfgNoComments -match 'mnm-force'
}
$checks += [pscustomobject]@{
    id = "mnm_force.plugin_source_exists"
    severity = "info"
    pass = $mnmForcePluginExists
    detail = if ($mnmForcePluginExists) { "mnm-force L1 plugin source present at .opencode/plugins/mnm-force/ (old L1 gate)" }
             else { "mnm-force L1 plugin source absent (removed 2026-10-04; enforcement is L4 omO claude_code.hooks)." }
}
$checks += [pscustomobject]@{
    id = "mnm_force.registered_in_opencode_jsonc"
    severity = "info"
    pass = $mnmForceInConfig
    detail = if ($mnmForceInConfig) { "opencode.jsonc plugin array contains mnm-force (old L1 gate)" }
             else { "opencode.jsonc plugin array has no mnm-force entry (L1 removed 2026-10-04)." }
}

# 8. mnm source installation (L2) - 2026-10-03 added
$mnmRoot = Join-Path $env:USERPROFILE ".make-no-mistakes"
$mnmSourceExists = Test-Path -LiteralPath (Join-Path $mnmRoot "skills/make-no-mistakes/scripts/mnm_start.sh")
$checks += [pscustomobject]@{
    id = "mnm_force.source_installed"
    severity = "warning"
    pass = $mnmSourceExists
    detail = if ($mnmSourceExists) { "mnm source cloned at $mnmRoot; verdict_state.py available to mnm-force plugin" }
             else { "mnm source NOT INSTALLED at $mnmRoot. Run .\scripts\install-mnm.ps1. Plugin still runs but in gate_skip mode." }
}

# 9. core.hooksPath = .githooks (L3 OS backstop) - 2026-10-03 added
$repoRoot = Split-Path -Parent $PSScriptRoot
$gitHooksPath = ""
if (Test-Path -LiteralPath (Join-Path $repoRoot ".git")) {
    $gitHooksPath = (& git -C $repoRoot config --get core.hooksPath 2>&1).Trim()
}
$checks += [pscustomobject]@{
    id = "mnm_force.core_hooksPath"
    severity = "warning"
    pass = ($gitHooksPath -eq ".githooks")
    detail = if ($gitHooksPath -eq ".githooks") { "core.hooksPath = .githooks (L3 commit gate active)" }
             elseif ($gitHooksPath -eq "") { "core.hooksPath unset; .githooks/pre-commit will NOT fire. Run install-mnm.ps1 step 5." }
             else { "core.hooksPath = '$gitHooksPath' (expected '.githooks'). Commit-time mnm gate may be skipped." }
}

# 10. mnm PreToolUse in ~/.claude/settings.json (L4 hard deny) - 2026-10-03 added
$mnmHookWired = $false
$claudeSettingsPath = Join-Path $env:USERPROFILE ".claude/settings.json"
if (Test-Path -LiteralPath $claudeSettingsPath) {
    $settingsText = Get-Content -LiteralPath $claudeSettingsPath -Raw
    $mnmHookWired = ($settingsText -match 'pretooluse-protect\.sh') -and ($settingsText -match 'stop-loop\.sh')
}
$checks += [pscustomobject]@{
    id = "mnm_force.settings_json_harddeny"
    severity = "warning"
    pass = $mnmHookWired
    detail = if ($mnmHookWired) { "mnm PreToolUse + Stop hooks present in ~/.claude/settings.json (L4 hard tool-deny active)" }
             else { "mnm PreToolUse/Stop NOT wired in ~/.claude/settings.json. Run install-mnm.ps1 step 4 for hard tool-deny." }
}

# ────────────────────────────────────────────────────────────────────
# Assemble final JSON
# ────────────────────────────────────────────────────────────────────

$opencodeDebug = [ordered]@{
    ran = $ranDebug
    error = $debugError
    plugins_loaded = $pluginRegistered
    tools_task_enabled = $toolsTaskEnabled
    tools_teammate_enabled = $toolsTeammateEnabled
    default_agent = $defaultAgent
    model = $model
    permission_task_allow = $permissionTaskAllow
}

$globalOpencode = [ordered]@{
    path = $UserOpencodeConfig
    exists = (Test-Path -LiteralPath $UserOpencodeConfig)
}

$globalOmo = [ordered]@{
    path = $UserOmoConfig
    exists = $userOmoTeam.exists
    team_mode_present = $userOmoTeam.present
    team_mode_enabled = $userOmoTeam.enabled
}

$projectOmo = [ordered]@{
    path = $ProjectOmoConfig
    exists = $projectOmoTeam.exists
    team_mode_present = $projectOmoTeam.present
    team_mode_enabled = $projectOmoTeam.enabled
    team_spec_project_path = $ProjectTeamSpec
    team_spec_project_exists = $projectTeam.exists
    team_spec_project_valid_json = $projectTeam.valid_json
    team_spec_project_member_count = $projectTeam.member_count
}

$teamSpec = [ordered]@{
    name = $TeamName
    project_path = $ProjectTeamSpec
    user_path = $UserTeamSpec
    project_exists = $projectTeam.exists
    user_exists = $userTeam.exists
    project_valid_json = $projectTeam.valid_json
    user_valid_json = $userTeam.valid_json
    project_member_count = $projectTeam.member_count
    user_member_count = $userTeam.member_count
}

$diag = [ordered]@{
    schema_version = "1.0"
    checked_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
    cwd = (Get-Location).Path
    global_opencode_config = $globalOpencode
    global_omo_config = $globalOmo
    project_omo_config = $projectOmo
    opencode_debug = $opencodeDebug
    team_spec = $teamSpec
    checks = $checks
}

# Cleanup temp files (the dump's a few KB, no need to keep it around)
Remove-Item -LiteralPath $debugRawPath -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $debugStderrPath -ErrorAction SilentlyContinue

$json = $diag | ConvertTo-Json -Depth 10
if ($OutputPath) {
    [System.IO.File]::WriteAllText($OutputPath, $json, [System.Text.UTF8Encoding]::new($false))
    Write-Host "Written: $OutputPath"
} else {
    Write-Output $json
}

$criticalFail = @($checks | Where-Object { $_.severity -eq "critical" -and -not $_.pass }).Count
$warningFail = @($checks | Where-Object { $_.severity -eq "warning" -and -not $_.pass }).Count
if ($criticalFail -gt 0) { exit 1 }
if ($warningFail -gt 0) { exit 2 }
exit 0
