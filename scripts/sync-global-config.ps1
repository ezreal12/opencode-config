# scripts/sync-global-config.ps1
# ────────────────────────────────────────────────────────────────────
# Sync user `~/.config/opencode/opencode.jsonc` from project `opencode.jsonc`
# (source-of-truth).
#
# Why this exists:
#   README §3 Quick start copies opencode.jsonc to the global config dir ONCE.
#   After that, any project-level changes (e.g. default_agent swap, plugin
#   addition, MCP server pinning) only land in the project config. Other
#   working directories continue to use the stale global copy, so:
#     - default_agent: "Sisyphus - ultraworker" persists everywhere except this repo
#     - new MCP servers (e.g. playwright) don't appear in other projects
#     - the omO plugin block doesn't include sisyphus_agent / agent_order overrides
#   This script enforces project-as-source-of-truth and rewrites the global
#   config so the latest project settings apply from any working directory.
#
# Idempotent: safe to run multiple times. Backs up the existing global
# config to `~/.config/opencode/opencode.jsonc.bak.<timestamp>` before
# overwriting. Keeps at most 3 most-recent backups.
#
# Usage:
#   .\scripts\sync-global-config.ps1            # sync + verify
#   .\scripts\sync-global-config.ps1 -DryRun    # show diff only, do not write
#   .\scripts\sync-global-config.ps1 -VerboseOutput
#   .\scripts\sync-global-config.ps1 -Verify     # compare verifier v3 SHA256 only
#
# Companion script: scripts/sync-omo-user.ps1 (syncs ~/.omo/omo.jsonc)
# For both, run: .\scripts\sync-all.ps1   (one-shot convenience wrapper)

[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$VerboseOutput,
    [switch]$Verify
)

$ErrorActionPreference = "Stop"

$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ProjectConfig = Join-Path $ProjectRoot "opencode.jsonc"
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$UserConfigDir = Join-Path $UserHome ".config\opencode"
$UserConfig = Join-Path $UserConfigDir "opencode.jsonc"

$VerifierBackupRoot = Join-Path $UserHome ".opencode-skill-backups\verifier-loop-v3"
$VerifierFiles = @(
    @{ Label = "verifier-loop-controller.js"; Source = Join-Path $ProjectRoot ".opencode\plugins\verifier-loop-controller.js"; Dest = Join-Path $UserConfigDir "plugins\verifier-loop-controller.js" },
    @{ Label = "Verifier-Team-Lead.md"; Source = Join-Path $ProjectRoot ".opencode\agents\Verifier-Team-Lead.md"; Dest = Join-Path $UserConfigDir "agents\Verifier-Team-Lead.md" },
    @{ Label = "Verifier-Team-Member.md"; Source = Join-Path $ProjectRoot ".opencode\agents\Verifier-Team-Member.md"; Dest = Join-Path $UserConfigDir "agents\Verifier-Team-Member.md" },
    @{ Label = "verifier-team-loop\SKILL.md"; Source = Join-Path $ProjectRoot ".opencode\skills\verifier-team-loop\SKILL.md"; Dest = Join-Path $UserConfigDir "skills\verifier-team-loop\SKILL.md" }
)

# Companion verifier-progress files, kept separate from $VerifierFiles so the v3
# four-file (4/4) check stays unchanged. Same source/dest mapping as the sync pass.
$ProgressFiles = @(
    @{ Label = "verifier-progress\SKILL.md"; Source = Join-Path $ProjectRoot ".opencode\skills\verifier-progress\SKILL.md"; Dest = Join-Path $UserConfigDir "skills\verifier-progress\SKILL.md" },
    @{ Label = "verifier-progress-guard.js"; Source = Join-Path $ProjectRoot ".opencode\plugins\verifier-progress-guard.js"; Dest = Join-Path $UserConfigDir "plugins\verifier-progress-guard.js" },
    @{ Label = "verifier-progress-guard-core.mjs"; Source = Join-Path $ProjectRoot ".opencode\plugins\verifier-progress-guard-core.mjs"; Dest = Join-Path $UserConfigDir "plugins\verifier-progress-guard-core.mjs" }
)

function Write-Step {
    param([string]$Message, [string]$Color = "Cyan")
    Write-Host "[sync-global-config] $Message" -ForegroundColor $Color
}

# Validate inputs
Write-Step "Validating paths"
Write-Step "  Project config: $ProjectConfig"
Write-Step "  User config:    $UserConfig"

if (-not (Test-Path -LiteralPath $ProjectConfig)) {
    Write-Step "  ERROR: project config not found. Run from the repo root." "Red"
    exit 1
}

if (-not (Test-Path -LiteralPath $UserConfigDir)) {
    Write-Step "  Creating user dir: $UserConfigDir"
    if (-not $DryRun) {
        New-Item -ItemType Directory -Path $UserConfigDir -Force | Out-Null
    }
}

# Verify-only mode: compare the four verifier files, copy nothing.
if ($Verify) {
    Write-Step "Verifying verifier files (SHA256)"
    $mismatch = 0
    $verifierMatch = 0
    foreach ($vf in $VerifierFiles) {
        if (-not (Test-Path -LiteralPath $vf.Source)) {
            Write-Step "  FAIL $($vf.Label): repo file missing" "Red"
            $mismatch++
            continue
        }
        if (-not (Test-Path -LiteralPath $vf.Dest)) {
            Write-Step "  FAIL $($vf.Label): global file missing" "Red"
            $mismatch++
            continue
        }
        $srcHash = (Get-FileHash -LiteralPath $vf.Source -Algorithm SHA256).Hash
        $dstHash = (Get-FileHash -LiteralPath $vf.Dest -Algorithm SHA256).Hash
        if ($srcHash -eq $dstHash) {
            Write-Step "  MATCH $($vf.Label)" "Green"
            $verifierMatch++
        } else {
            Write-Step "  DIFF  $($vf.Label) repo=$srcHash global=$dstHash" "Red"
            $mismatch++
        }
    }
    $verifierCountColor = if ($mismatch -gt 0) { "Red" } else { "Green" }
    Write-Step "Verifier v3: $verifierMatch/$($VerifierFiles.Count) MATCH" $verifierCountColor

    Write-Step "Verifying verifier-progress files (SHA256)"
    $progressMismatch = 0
    $progressMatch = 0
    foreach ($pf in $ProgressFiles) {
        if (-not (Test-Path -LiteralPath $pf.Source)) {
            Write-Step "  FAIL $($pf.Label): repo file missing ($($pf.Source))" "Red"
            $progressMismatch++
            continue
        }
        if (-not (Test-Path -LiteralPath $pf.Dest)) {
            Write-Step "  FAIL $($pf.Label): global file missing ($($pf.Dest))" "Red"
            $progressMismatch++
            continue
        }
        $srcHash = (Get-FileHash -LiteralPath $pf.Source -Algorithm SHA256).Hash
        $dstHash = (Get-FileHash -LiteralPath $pf.Dest -Algorithm SHA256).Hash
        if ($srcHash -eq $dstHash) {
            Write-Step "  MATCH $($pf.Label)" "Green"
            $progressMatch++
        } else {
            Write-Step "  DIFF  $($pf.Label) repo=$srcHash global=$dstHash" "Red"
            $progressMismatch++
        }
    }
    $progressCountColor = if ($progressMismatch -gt 0) { "Red" } else { "Green" }
    Write-Step "Verifier progress: $progressMatch/$($ProgressFiles.Count) MATCH" $progressCountColor

    if ($mismatch -gt 0) {
        Write-Step "FAILED: $mismatch verifier file(s) differ or are missing." "Red"
    }
    if ($progressMismatch -gt 0) {
        Write-Step "FAILED: $progressMismatch verifier-progress file(s) differ or are missing." "Red"
    }
    if ($mismatch -gt 0 -or $progressMismatch -gt 0) {
        exit 1
    }
    Write-Step "OK: all verifier files match." "Green"
    Write-Step "OK: all verifier-progress files match." "Green"
    exit 0
}

# Compare
$projectContent = Get-Content -LiteralPath $ProjectConfig -Raw -Encoding UTF8
$userExists = Test-Path -LiteralPath $UserConfig
$userContent = if ($userExists) { Get-Content -LiteralPath $UserConfig -Raw -Encoding UTF8 } else { "" }

$configChanged = $false
if ($userExists -and ($projectContent -eq $userContent)) {
    Write-Step "Config already in sync - no write needed." "Green"
} else {
    $configChanged = $true
}

if (-not $userExists) {
    Write-Step "User config does not exist - will create." "Yellow"
} elseif ($configChanged) {
    Write-Step "Difference detected. Project config has changes not present in user config." "Yellow"
    if ($VerboseOutput) {
        $projLen = $projectContent.Length
        $userLen = $userContent.Length
        Write-Step "  Project size: $projLen bytes; User size: $userLen bytes"
    }
}

# Backup (with rotation: keep at most 3 most-recent .bak.<timestamp> files)
$KeepBackupCount = 3
if ($userExists -and $configChanged -and -not $DryRun) {
    $existingBackups = Get-ChildItem -LiteralPath $UserConfigDir -Filter 'opencode.jsonc.bak.*' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending
    if ($existingBackups -and $existingBackups.Count -gt $KeepBackupCount) {
        $toDelete = $existingBackups | Select-Object -Skip $KeepBackupCount
        foreach ($old in $toDelete) {
            Remove-Item -LiteralPath $old.FullName -Force -ErrorAction SilentlyContinue
            if ($VerboseOutput) {
                Write-Step "  Pruned old backup: $($old.Name)"
            }
        }
    }
    $ts = Get-Date -Format 'yyyy-MM-ddTHH-mm-ss-fffZ'
    $bak = Join-Path $UserConfigDir "opencode.jsonc.bak.$ts"
    Copy-Item -LiteralPath $UserConfig -Destination $bak -Force
    Write-Step "  Backed up to: $bak"
}

# Write with UTF-8 BOM (AGENTS.md note: BOM 없이 한글/주석 있는 jsonc는
# PowerShell 5.1에서 파싱 깨질 수 있음. opencode 자체는 jsonc 인식 OK이지만
# 다른 도구/PowerShell 호환을 위해 BOM 포함 저장)
if ($DryRun) {
    Write-Step "DRY RUN - would copy project -> user. Exiting." "Yellow"
    exit 0
}

if ($configChanged) {
    $utf8Bom = New-Object System.Text.UTF8Encoding($true)
    [System.IO.File]::WriteAllText($UserConfig, $projectContent, $utf8Bom)
    Write-Step "Synced global config from project source-of-truth." "Green"
}

# Sync instruction files. opencode.jsonc resolves relative instruction paths
# against the global config dir, so .opencode/instructions/*.md must exist there
# or the config entries load nothing (silent failure).
$ProjectInstructions = Join-Path $ProjectRoot ".opencode\instructions"
$UserInstructions = Join-Path $UserConfigDir ".opencode\instructions"
if (Test-Path -LiteralPath $ProjectInstructions) {
    if (-not (Test-Path -LiteralPath $UserInstructions)) {
        New-Item -ItemType Directory -Path $UserInstructions -Force | Out-Null
    }
    $copied = 0
    foreach ($file in Get-ChildItem -LiteralPath $ProjectInstructions -Filter "*.md" -File) {
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $UserInstructions $file.Name) -Force
        $copied++
    }
    Write-Step "  Synced $copied instruction file(s) -> $UserInstructions" "Green"
}

# Gate: refuse to distribute a plugin that exports anything but async plugin factories.
# OpenCode calls EVERY function export of a plugin module as a plugin; a helper export that
# returns null makes every hook dispatch fail with "Unexpected server error" (2026-11-21).
# Rules + rationale: scripts/check-plugin-exports.mjs, .opencode/instructions/plugin-authoring.md
$pluginCheckRunner = $null
foreach ($candidate in @("bun", "node")) {
    $cmd = Get-Command $candidate -ErrorAction SilentlyContinue
    if ($cmd) { $pluginCheckRunner = $cmd.Source; break }
}
if (-not $pluginCheckRunner) {
    Write-Step "FAILED: bun or node is required to run scripts\check-plugin-exports.mjs (plugin export gate)." "Red"
    exit 1
}
Write-Step "Checking plugin exports (project .opencode\plugins)" "Cyan"
& $pluginCheckRunner (Join-Path $ProjectRoot "scripts\check-plugin-exports.mjs") (Join-Path $ProjectRoot ".opencode\plugins") | ForEach-Object { Write-Step "  $_" "Gray" }
if ($LASTEXITCODE -ne 0) {
    Write-Step "FAILED: plugin export check found violations. Nothing was synced. Fix them (see .opencode\instructions\plugin-authoring.md)." "Red"
    exit 1
}

# Sync enforcement plugins -> ~/.config/opencode/plugins/
# OpenCode auto-loads <configDir>/{plugin,plugins}/*.{ts,js}, so a copy in the global
# plugins/ dir enforces the plugin in EVERY project on this PC. The opencode.jsonc entry
# is project-relative (.opencode/plugins/...) and only resolves inside this repo.
if (-not $DryRun) {
    # Verifier v3: copy four files only, with a timestamped backup first.
    $verifierChanged = @()
    foreach ($vf in $VerifierFiles) {
        if (-not (Test-Path -LiteralPath $vf.Source)) {
            Write-Step "  WARN verifier source missing: $($vf.Label)" "Yellow"
            continue
        }
        $unchanged = $false
        if (Test-Path -LiteralPath $vf.Dest) {
            $srcHash = (Get-FileHash -LiteralPath $vf.Source -Algorithm SHA256).Hash
            $dstHash = (Get-FileHash -LiteralPath $vf.Dest -Algorithm SHA256).Hash
            $unchanged = ($srcHash -eq $dstHash)
        }
        if ($unchanged) {
            Write-Step "  SKIP verifier $($vf.Label) (unchanged)" "Yellow"
            continue
        }
        $verifierChanged += $vf
    }
    if ($verifierChanged.Count -gt 0) {
        $tsVerifier = Get-Date -Format 'yyyy-MM-ddTHH-mm-ss-fffZ'
        $verifierBackupDir = Join-Path $VerifierBackupRoot $tsVerifier
        New-Item -ItemType Directory -Path $verifierBackupDir -Force | Out-Null
        foreach ($vf in $verifierChanged) {
            if (Test-Path -LiteralPath $vf.Dest) {
                $bakName = ($vf.Label -replace '[\\/]', '__')
                Copy-Item -LiteralPath $vf.Dest -Destination (Join-Path $verifierBackupDir $bakName) -Force
            }
            $destParent = Split-Path -Parent $vf.Dest
            if (-not (Test-Path -LiteralPath $destParent)) { New-Item -ItemType Directory -Path $destParent -Force | Out-Null }
            Copy-Item -LiteralPath $vf.Source -Destination $vf.Dest -Force
            Write-Step "  Synced verifier $($vf.Label) -> $($vf.Dest)" "Green"
        }
        Write-Step "  Verifier backup: $verifierBackupDir" "Green"
    } else {
        Write-Step "  Verifier files already in sync." "Green"
    }
    # Companion progress-contract skill. Both verifier agents load it before planning
    # or dispatching. Kept OUT of $VerifierFiles on purpose: -Verify keeps reporting the
    # four v3 files (4/4) that the existing loop regression depends on.
    $progressSkill = Join-Path $ProjectRoot ".opencode\skills\verifier-progress\SKILL.md"
    $progressSkillDest = Join-Path $UserConfigDir "skills\verifier-progress\SKILL.md"
    if (Test-Path -LiteralPath $progressSkill) {
        $progressDestParent = Split-Path -Parent $progressSkillDest
        if (-not (Test-Path -LiteralPath $progressDestParent)) { New-Item -ItemType Directory -Path $progressDestParent -Force | Out-Null }
        $progressUnchanged = $false
        if (Test-Path -LiteralPath $progressSkillDest) {
            $progressSrcHash = (Get-FileHash -LiteralPath $progressSkill -Algorithm SHA256).Hash
            $progressDstHash = (Get-FileHash -LiteralPath $progressSkillDest -Algorithm SHA256).Hash
            $progressUnchanged = ($progressSrcHash -eq $progressDstHash)
        }
        if ($progressUnchanged) {
            Write-Step "  SKIP verifier-progress\SKILL.md (unchanged)" "Yellow"
        } else {
            Copy-Item -LiteralPath $progressSkill -Destination $progressSkillDest -Force
            Write-Step "  Synced verifier-progress\SKILL.md -> $progressSkillDest" "Green"
        }
    } else {
        Write-Step "  WARN companion skill missing: verifier-progress\SKILL.md (agents load it first)" "Yellow"
    }
    $UserPluginsDir = Join-Path $UserConfigDir "plugins"
    if (-not (Test-Path -LiteralPath $UserPluginsDir)) {
        New-Item -ItemType Directory -Path $UserPluginsDir -Force | Out-Null
    }
    # The progress guard blocks vs_start / verifier_loop_begin_dispatch until a todo list
    # exists. Entry plugin and its core module must move together (relative import).
    foreach ($pluginName in @("bash-timeout-guard.js", "fable-method-guard.js", "verifier-progress-guard.js")) {
        $projectPlugin = Join-Path $ProjectRoot (Join-Path ".opencode\plugins" $pluginName)
        if (Test-Path -LiteralPath $projectPlugin) {
            Copy-Item -LiteralPath $projectPlugin -Destination (Join-Path $UserPluginsDir $pluginName) -Force
            Write-Step "  Synced $pluginName -> $UserPluginsDir" "Green"
        }
    }
    foreach ($guardModule in @("verifier-progress-guard-core.mjs")) {
        $guardSrc = Join-Path $ProjectRoot (Join-Path ".opencode\plugins" $guardModule)
        if (Test-Path -LiteralPath $guardSrc) {
            Copy-Item -LiteralPath $guardSrc -Destination (Join-Path $UserPluginsDir $guardModule) -Force
            Write-Step "  Synced $guardModule -> $UserPluginsDir" "Green"
        }
    }
    # Parallel-Sisyphus is a directory-backed plugin: the entry and every module must move together.
    $psEntry = Join-Path $ProjectRoot ".opencode\plugins\parallel-sisyphus.js"
    $psDir = Join-Path $ProjectRoot ".opencode\plugins\parallel-sisyphus"
    if (Test-Path -LiteralPath $psEntry) {
        Copy-Item -LiteralPath $psEntry -Destination (Join-Path $UserPluginsDir "parallel-sisyphus.js") -Force
        Write-Step "  Synced parallel-sisyphus.js -> $UserPluginsDir" "Green"
    }
    if (Test-Path -LiteralPath $psDir) {
        $psDest = Join-Path $UserPluginsDir "parallel-sisyphus"
        if (-not (Test-Path -LiteralPath $psDest)) { New-Item -ItemType Directory -Path $psDest -Force | Out-Null }
        Copy-Item -Path (Join-Path $psDir '*') -Destination $psDest -Recurse -Force
        Write-Step "  Synced parallel-sisyphus/ -> $UserPluginsDir" "Green"
    }
    # Verifier-Engine is a directory-backed plugin: the entry and every module must move together.
    $veEntry = Join-Path $ProjectRoot ".opencode\plugins\verifier-engine.js"
    $veDir = Join-Path $ProjectRoot ".opencode\plugins\verifier-engine"
    if (Test-Path -LiteralPath $veEntry) {
        Copy-Item -LiteralPath $veEntry -Destination (Join-Path $UserPluginsDir "verifier-engine.js") -Force
        Write-Step "  Synced verifier-engine.js -> $UserPluginsDir" "Green"
    }
    if (Test-Path -LiteralPath $veDir) {
        $veDest = Join-Path $UserPluginsDir "verifier-engine"
        if (-not (Test-Path -LiteralPath $veDest)) { New-Item -ItemType Directory -Path $veDest -Force | Out-Null }
        Copy-Item -Path (Join-Path $veDir '*') -Destination $veDest -Recurse -Force
        Write-Step "  Synced verifier-engine/ -> $UserPluginsDir" "Green"
    }

    # The three Parallel-Sisyphus agent definitions travel with the plugin.
    $UserAgentsDir = Join-Path $UserConfigDir "agents"
    if (-not (Test-Path -LiteralPath $UserAgentsDir)) { New-Item -ItemType Directory -Path $UserAgentsDir -Force | Out-Null }
    foreach ($agentName in @("Parallel-Sisyphus.md", "Parallel-Worker.md", "verifier.md", "Verifier-Sisyphus.md", "Verifier-Worker.md")) {
        $projectAgent = Join-Path $ProjectRoot (Join-Path ".opencode\agents" $agentName)
        if (Test-Path -LiteralPath $projectAgent) {
            $targetAgent = Join-Path $UserAgentsDir $agentName
            $agentUnchanged = $false
            if (Test-Path -LiteralPath $targetAgent) {
                $srcHash = (Get-FileHash -LiteralPath $projectAgent -Algorithm SHA256).Hash
                $dstHash = (Get-FileHash -LiteralPath $targetAgent -Algorithm SHA256).Hash
                $agentUnchanged = ($srcHash -eq $dstHash)
            }
            if ($agentUnchanged) {
                Write-Step "  SKIP $agentName (unchanged)" "Yellow"
            } else {
                Copy-Item -LiteralPath $projectAgent -Destination $targetAgent -Force
                Write-Step "  Synced $agentName -> $UserAgentsDir" "Green"
            }
        }
    }
}

# Sync AGENTS.md -> ~/.config/opencode/AGENTS.md
# opencode.jsonc 의 instructions 배열이 "AGENTS.md" 를 상대경로로 참조하므로,
# 글로벌 config 디렉토리에 사본이 있어야 다른 프로젝트에서도 같은 룰이 적용된다.
# 이 동기화가 없으면 프로젝트 바깥에서는 프로젝트 룰이 조용히 사라진다 (silent failure).
$ProjectAgentsMd = Join-Path $ProjectRoot "AGENTS.md"
$UserAgentsMd = Join-Path $UserConfigDir "AGENTS.md"
if (Test-Path -LiteralPath $ProjectAgentsMd) {
    $agentsMdContent = Get-Content -LiteralPath $ProjectAgentsMd -Raw -Encoding UTF8
    $agentsChanged = $true
    if (Test-Path -LiteralPath $UserAgentsMd) {
        $userAgentsMdContent = Get-Content -LiteralPath $UserAgentsMd -Raw -Encoding UTF8
        $agentsChanged = ($agentsMdContent -ne $userAgentsMdContent)
    }
    if ($agentsChanged) {
        if (-not $DryRun) {
            $tsAgents = Get-Date -Format 'yyyy-MM-ddTHH-mm-ss-fffZ'
            Copy-Item -LiteralPath $UserAgentsMd -Destination "$UserAgentsMd.bak.$tsAgents" -Force -ErrorAction SilentlyContinue
            Copy-Item -LiteralPath $ProjectAgentsMd -Destination $UserAgentsMd -Force
        }
        Write-Step "  Synced AGENTS.md -> $UserAgentsMd" "Green"
    } else {
        Write-Step "  AGENTS.md already in sync - no write needed." "Green"
    }
}

# Verify (best-effort grep; not a full jsonc parse)
Write-Step "Verifying key fields in synced config"
$verifyText = Get-Content -LiteralPath $UserConfig -Raw -Encoding UTF8
$ok = $true
if ($verifyText -like '*default_agent*') { Write-Step "  default_agent: present" "Green" } else { Write-Step "  default_agent: MISSING" "Red"; $ok = $false }
if ($verifyText -like '*plugin*oh-my-openagent*') { Write-Step "  plugin: oh-my-openagent (v4) present" "Green" } else { Write-Step "  plugin: oh-my-openagent (v4) MISSING" "Red"; $ok = $false }
if ($verifyText -like '*MiniMax*') { Write-Step "  provider: MiniMax present" "Green" } else { Write-Step "  provider: MiniMax MISSING" "Red"; $ok = $false }
if ($verifyText -like '*mcp*playwright*') { Write-Step "  mcp.playwright: present" "Green" } else { Write-Step "  mcp.playwright: missing (optional)" "Yellow" }
if ($verifyText -like '*mcp*markmap*') { Write-Step "  mcp.markmap: present" "Green" } else { Write-Step "  mcp.markmap: missing (optional)" "Yellow" }
# Derive the check from the project config's instructions[] so this list can
# never drift from the actual config again.
$missingInstructions = @()
$projectCfgRaw = Get-Content -LiteralPath $ProjectConfig -Raw -Encoding UTF8
$instrMatch = [regex]::Match($projectCfgRaw, '"instructions"\s*:\s*\[(?<body>[\s\S]*?)\]')
if ($instrMatch.Success) {
    $referenced = [regex]::Matches($instrMatch.Groups['body'].Value, '"([^"]+)"') | ForEach-Object { $_.Groups[1].Value }
    foreach ($rel in $referenced) {
        if ($rel -eq 'AGENTS.md') { continue }
        if (-not (Test-Path -LiteralPath (Join-Path $UserConfigDir $rel))) { $missingInstructions += $rel }
    }
} else {
    Write-Step "  instructions: could not parse instructions[] from project config" "Red"
    $ok = $false
}
if ($missingInstructions.Count -eq 0) { Write-Step "  instructions: every referenced file present" "Green" } else { Write-Step ("  instructions: MISSING -> " + ($missingInstructions -join ", ")) "Yellow" }
if (Test-Path -LiteralPath $UserAgentsMd) {
    $userAgentsText = Get-Content -LiteralPath $UserAgentsMd -Raw -Encoding UTF8
    if ($userAgentsText -like '*superpowers*') { Write-Step "  AGENTS.md: superpowers rule present" "Green" } else { Write-Step "  AGENTS.md: superpowers rule MISSING" "Yellow" }
} else { Write-Step "  AGENTS.md: MISSING in global config dir" "Yellow" }


if (-not $ok) {
    Write-Step "  WARN: synced config is missing key fields. Check project opencode.jsonc." "Yellow"
    exit 1
}

Write-Step "Done. Restart OpenCode TUI to pick up the new config." "Green"
exit 0


