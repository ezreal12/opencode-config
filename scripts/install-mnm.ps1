# scripts/install-mnm.ps1
# =====================================================================
# make-no-mistakes ��ġ ��ũ��Ʈ (Windows PowerShell 5.1 ȣȯ)
#
# �뵵: make-no-mistakes(mnm) v0.13.0+ ��ġ + OpenCode hook bridge + git-hook backstop.
# 2026-10-01: omO (T2 advisory) + mnm (T4 hard-block) ���� ���з� �ۼ�.
#
# - OpenCode >= 1.18 (omO �� hook-loader ���)
# - Python 3.x (mnm pre-commit hook �� �ʿ�)
# - Git >= 2.x
# - Bash (Git Bash / WSL; install.sh ��� ��)
#
# ���̼��: �� ���� ���ص� ���� (idempotent). settings.json / hook ���ϵ� ���.
#
[CmdletBinding()]
param(
    [switch]$Force,           # Switch console output into overwrite mode (settings.json 재작성 시)
    [switch]$VerboseOutput    # 추가 로그
)

$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-mnm-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

function Write-Step {
    param([string]$Message)
    Write-Host "[install-mnm] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-mnm] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# =====================================================================
# Step 1: prereq verify
# =====================================================================
Write-Step "verifying prereqs"

# Git
try {
    $gitVersion = & git --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git command failed" }
    Write-Step "  Git: $gitVersion"
} catch {
    Write-Error-Step "Git not installed. Install: https://git-scm.com/"
    exit 1
}

# Python 3 (mnm pre-commit hook + WINVERDAN parsing uses python3)
try {
    $pyVersion = & python --version 2>&1
    if ($LASTEXITCODE -ne 0) {
        $pyVersion = & py --version 2>&1
        if ($LASTEXITCODE -ne 0) { throw "python not found" }
    }
    Write-Step "  Python: $pyVersion"
} catch {
    Write-Error-Step "Python 3 not installed. mnm pre-commit hook requires python3 in PATH."
    Write-Error-Step "Install: https://www.python.org/downloads/  (add python3 to PATH)"
    exit 1
}

# =====================================================================
# Step 1b (2026-10-04): Windows compatibility — PYTHONUTF8=1 + python3 wrapper
# =====================================================================
# mnm source scripts call `python3` directly (e.g. mnm_start.sh line 24, hooks/pretooluse-protect.sh).
# Windows ships `python3.exe` only as a Microsoft Store placeholder (size 0), so all mnm scripts
# fail with "Python was not found; run without arguments to install from the Microsoft Store".
# Fix: set PYTHONUTF8=1 (overrides Windows default cp949 encoding) and install a python3.cmd wrapper
# at C:\Users\<user>\bin\python3 that delegates to the real Python 3 install.
# Reference: MNM-VERIFICATION-2026-10-04.md Test 1-A / 1-B-5 (Windows compat issues found 2026-10-04).
Write-Step "configuring Windows compatibility (PYTHONUTF8=1 + python3 wrapper)"

# 1b-1: PYTHONUTF8=1 (User scope, persistent across sessions)
$pyutf8Current = [Environment]::GetEnvironmentVariable("PYTHONUTF8", "User")
if ($pyutf8Current -eq "1") {
    Write-Step "  [OK] PYTHONUTF8=1 already set (User scope)"
} else {
    try {
        [Environment]::SetEnvironmentVariable("PYTHONUTF8", "1", "User")
        Write-Step "  [+] PYTHONUTF8=1 set (User scope, persistent)"
    } catch {
        Write-Error-Step "Failed to set PYTHONUTF8=1 (User scope): $($_.Exception.Message)"
    }
}

# 1b-2: python3 wrapper at C:\Users\<user>\bin\python3
$binDir = Join-Path $env:USERPROFILE "bin"
$py3Wrapper = Join-Path $binDir "python3"
$realPython = (Get-Command python -ErrorAction SilentlyContinue).Source
if (-not $realPython) { $realPython = (Get-Command py -ErrorAction SilentlyContinue).Source }
if (-not $realPython) {
    Write-Error-Step "Cannot find real python.exe; cannot create python3 wrapper"
} else {
    if (-not (Test-Path $binDir)) {
        New-Item -ItemType Directory -Force -Path $binDir | Out-Null
    }
    if (Test-Path $py3Wrapper) {
        Write-Step "  [OK] python3 wrapper already exists at $py3Wrapper"
    } else {
        # Git Bash style: invokes real python.exe with all args
        $wrapper = "#!/usr/bin/env bash`nexec `"$realPython`" `"`$@`""
        Set-Content -Path $py3Wrapper -Value $wrapper -Encoding UTF8
        Write-Step "  [+] python3 wrapper created at $py3Wrapper -> $realPython"
    }
    # 1b-3: Add bin dir to User PATH (persistent)
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    if ($userPath -like "*$binDir*") {
        Write-Step "  [OK] $binDir already in User PATH"
    } else {
        $newPath = "$binDir;$userPath"
        [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
        Write-Step "  [+] $binDir added to User PATH (persistent)"
    }
    Write-Step "  [INFO] mnm scripts can now call `python3` from bash; PYTHONUTF8=1 prevents cp949 default encoding errors"
}

# =====================================================================
# Step 1c (2026-10-21): resolve a REAL bash for the mnm hooks
# =====================================================================
# On Windows a bare `bash` resolves to C:\Windows\System32\bash.exe (the WSL launcher stub)
# whenever no WSL distribution is installed. A hook command of `bash '<script>.sh'` then dies
# with "Windows Subsystem for Linux has no installed distributions" (exit 1) on EVERY PreToolUse
# and Stop. omO's claude-code-hooks bridge fails open, so the guard is silently NOT enforced while
# settings.json still shows it wired. Fix: resolve a real bash (Git Bash) and write its ABSOLUTE
# path into settings.json. Re-running this script re-resolves it, so a moved Git install heals.
# Reference: anthropics/claude-code#22700, anthropics/claude-code#37634,
#            anthropics/claude-plugins-official#2697
Write-Step "resolving a real bash for mnm hooks (WSL launchers are skipped)"
$wslLaunchers = @(
    (Join-Path $env:SystemRoot 'System32\bash.exe'),
    (Join-Path $env:SystemRoot 'Sysnative\bash.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\WindowsApps\bash.exe')
)
$bashCandidates = @(
    (Join-Path $env:ProgramFiles 'Git\bin\bash.exe')
)
if (${env:ProgramFiles(x86)}) { $bashCandidates += (Join-Path ${env:ProgramFiles(x86)} 'Git\bin\bash.exe') }
if ($env:LOCALAPPDATA) { $bashCandidates += (Join-Path $env:LOCALAPPDATA 'Programs\Git\bin\bash.exe') }
$gitExe = (Get-Command git -ErrorAction SilentlyContinue).Source
if ($gitExe) {
    $gitRoot = Split-Path (Split-Path $gitExe -Parent) -Parent
    $bashCandidates += (Join-Path $gitRoot 'bin\bash.exe')
}
$mnmBash = $null
foreach ($c in ($bashCandidates | Where-Object { $_ })) {
    if ((Test-Path $c) -and ($wslLaunchers -notcontains $c)) { $mnmBash = $c; break }
}
if (-not $mnmBash) {
    $bashOnPath = (Get-Command bash -ErrorAction SilentlyContinue).Source
    if ($bashOnPath -and ($wslLaunchers -notcontains $bashOnPath)) { $mnmBash = $bashOnPath }
}
if (-not $mnmBash) {
    Write-Error-Step "No real bash found (only WSL launchers present). mnm hooks would fail silently."
    Write-Error-Step "Install Git for Windows (https://git-scm.com/) so Git\bin\bash.exe exists, then re-run this script."
    exit 1
}
Write-Step "  [OK] bash for mnm hooks: $mnmBash"

# OpenCode

# OpenCode
try {
    $ocVersion = & opencode --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "opencode command failed" }
    Write-Step "  OpenCode: $ocVersion"
} catch {
    Write-Error-Step "OpenCode not installed. Install: npm install -g opencode-ai"
    exit 1
}

# mnm target path
$mnmRoot = Join-Path $env:USERPROFILE ".make-no-mistakes"
Write-Step "  mnm target: $mnmRoot"

# =====================================================================
# Step 2: git clone (or skip if already cloned)
# =====================================================================
Write-Step "fetching make-no-mistakes source"
if (Test-Path $mnmRoot) {
    Write-Step "  [SKIP] $mnmRoot already exists. Run \`git -C $mnmRoot pull\` manually if you want updates."
}
if (-not (Test-Path $mnmRoot)) {
    try {
        & git clone https://github.com/momomuchu/make-no-mistakes $mnmRoot 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "git clone failed (exit=$LASTEXITCODE)" }
        Write-Step "  [OK] cloned to $mnmRoot"
    } catch {
        Write-Error-Step "git clone failed: $($_.Exception.Message)"
        Write-Error-Step "Manual: git clone https://github.com/momomuchu/make-no-mistakes $mnmRoot"
        exit 1
    }
}

# Convert install.sh CRLF -> LF if needed (mnm source ships with CRLF on Windows clones)
$installSh = Join-Path $mnmRoot "install.sh"
if (Test-Path $installSh) {
    $bytes = [System.IO.File]::ReadAllBytes($installSh)
    $crCount = ($bytes | Where-Object { $_ -eq 13 }).Count
    if ($crCount -gt 0) {
        $newBytes = $bytes | Where-Object { $_ -ne 13 }
        [System.IO.File]::WriteAllBytes($($installSh), $newBytes)
        Write-Step "  [FIX] install.sh: removed $crCount CR bytes (CRLF -> LF)"
    }
}

# =====================================================================
# Step 3: link 5 mnm skills to discovery paths
# =====================================================================
Write-Step "linking 5 mnm skills to ~/.claude/skills + ~/.agents/skills (junction on Windows)"

$mnmSkills = @("make-no-mistakes", "mnm-planner", "mnm-test-author", "mnm-verify", "mnm-integrator")
$claudeSkillsDir = Join-Path $env:USERPROFILE ".claude\skills"
$agentsSkillsDir = Join-Path $env:USERPROFILE ".agents\skills"
if (-not (Test-Path $claudeSkillsDir)) { New-Item -ItemType Directory -Force -Path $claudeSkillsDir | Out-Null }
if (-not (Test-Path $agentsSkillsDir)) { New-Item -ItemType Directory -Force -Path $agentsSkillsDir | Out-Null }

$linkedCount = 0
foreach ($s in $mnmSkills) {
    $src = Join-Path "$mnmRoot\skills" $s
    if (-not (Test-Path $src)) { Write-Error-Step "missing source skill: $src"; continue }

    foreach ($destRoot in @($claudeSkillsDir, $agentsSkillsDir)) {
        $linkPath = Join-Path $destRoot $s
        if (Test-Path $linkPath) {
            Write-Step "    [OK] $s already linked to $destRoot"
            continue
        }
        try {
            New-Item -ItemType Junction -Path $linkPath -Target $src -ErrorAction Stop | Out-Null
            $linkedCount++
            Write-Step "    [OK] $s -> $linkPath"
        } catch {
            Write-Error-Step "    junction failed for $s -> $linkPath ($($_.Exception.Message))"
            Write-Error-Step "    fallback: try WSL bash: ln -s `"$src`" `"$linkPath`""
        }
    }
}
Write-Step "  [OK] $linkedCount new junction(s) created (existing links preserved)"

# =====================================================================
# Step 4: wire mnm hooks into ~/.claude/settings.json (omO hook bridge)
# =====================================================================
# omO의 hook-loader가 OpenCode plugin lifecycle의 PreToolUse/Stop에 mnm hook을 매핑.
# settings.json의 "hooks" 섹션에 mnm PreToolUse/Stop 블록을 추가.
# 안전을 위해 ConvertFrom-Json/ConvertTo-Json 대신 텍스트 매칭으로 단순 추가.
Write-Step "wiring mnm hooks into ~/.claude/settings.json (omO hook bridge: claude_code.hooks=true)"

$claudeDir = Join-Path $env:USERPROFILE ".claude"
$settingsPath = Join-Path $claudeDir "settings.json"

if (-not (Test-Path $claudeDir)) {
    New-Item -ItemType Directory -Force -Path $claudeDir | Out-Null
    Write-Step "  created $claudeDir"
}

# Backup existing settings.json
if ((Test-Path $settingsPath) -and -not $Force) {
    $backupPath = "$settingsPath.pre-mnm-$(Get-Date -Format 'yyyyMMdd-HHmmss').bak"
    Copy-Item $settingsPath $backupPath -Force
    Write-Step "  [BAK] $settingsPath -> $backupPath"
}

# Verify mnm hook scripts exist
$mnmPretooluse = Join-Path $mnmRoot "skills\make-no-mistakes\hooks\pretooluse-protect.sh"
$mnmStopLoop = Join-Path $mnmRoot "skills\make-no-mistakes\hooks\stop-loop.sh"
if (-not (Test-Path $mnmPretooluse)) { Write-Error-Step "mnm pretooluse-protect.sh missing: $mnmPretooluse"; exit 1 }
if (-not (Test-Path $mnmStopLoop)) { Write-Error-Step "mnm stop-loop.sh missing: $mnmStopLoop"; exit 1 }

# Read existing settings.json raw text
$settingsContent = ""
if (Test-Path $settingsPath) {
    $settingsContent = Get-Content $settingsPath -Raw
}

# Safe merge: ConvertFrom-Json → check existing mnm wiring → add if absent.
# Preserves other hooks (e.g. existing telemetry hooks).
try {
    $settingsContent = Get-Content $settingsPath -Raw
    if (-not $settingsContent.Trim()) { $settingsContent = "{}" }
    $settingsObj = $settingsContent | ConvertFrom-Json -ErrorAction Stop

    # Ensure 'hooks' object exists
    if (-not ($settingsObj.PSObject.Properties.Name -contains 'hooks')) {
        $settingsObj | Add-Member -NotePropertyName 'hooks' -NotePropertyValue ([PSCustomObject]@{})
    }
    if (-not ($settingsObj.hooks.PSObject.Properties.Name -contains 'PreToolUse')) {
        $settingsObj.hooks | Add-Member -NotePropertyName 'PreToolUse' -NotePropertyValue @()
    }
    if (-not ($settingsObj.hooks.PSObject.Properties.Name -contains 'Stop')) {
        $settingsObj.hooks | Add-Member -NotePropertyName 'Stop' -NotePropertyValue @()
    }

    # Absolute path, never bare `bash`: on Windows a bare `bash` hits the WSL launcher stub and
    # the guard dies silently (see Step 1c).
    $pretooluseCmd = "`"$mnmBash`" `"$mnmPretooluse`""
    $stopCmd = "`"$mnmBash`" `"$mnmStopLoop`""

    # Check if mnm PreToolUse already wired
    $hasMnMPreToolUse = $false
    $preEntryIndex = -1
    for ($i = 0; $i -lt @($settingsObj.hooks.PreToolUse).Count; $i++) {
        foreach ($h in @($settingsObj.hooks.PreToolUse[$i].hooks)) {
            if ($h.command -like '*pretooluse-protect.sh*') { $hasMnMPreToolUse = $true; $preEntryIndex = $i; break }
        }
        if ($hasMnMPreToolUse) { break }
    }

    if (-not $hasMnMPreToolUse) {
        $newPreEntry = [PSCustomObject]@{
            matcher = 'Write|Edit|MultiEdit|Read|Bash'
            hooks = @([PSCustomObject]@{ type = 'command'; command = $pretooluseCmd })
        }
        $settingsObj.hooks.PreToolUse = @($settingsObj.hooks.PreToolUse + $newPreEntry)
        Write-Step "  [+] added mnm PreToolUse matcher"
    } else {
        # Already wired: repair the command if it still points at the broken bare `bash`.
        $existingPre = @($settingsObj.hooks.PreToolUse[$preEntryIndex].hooks) | Where-Object { $_.command -like '*pretooluse-protect.sh*' } | Select-Object -First 1
        if ($existingPre -and ($existingPre.command -ne $pretooluseCmd)) {
            $existingPre.command = $pretooluseCmd
            Write-Step "  [FIX] mnm PreToolUse command repaired -> $pretooluseCmd"
        } else {
            Write-Step "  [OK] mnm PreToolUse already wired"
        }
    }

    # Check if mnm Stop hook already wired
    $hasMnMStop = $false
    $stopEntryIndex = -1
    for ($i = 0; $i -lt @($settingsObj.hooks.Stop).Count; $i++) {
        foreach ($h in @($settingsObj.hooks.Stop[$i].hooks)) {
            if ($h.command -like '*stop-loop.sh*') { $hasMnMStop = $true; $stopEntryIndex = $i; break }
        }
        if ($hasMnMStop) { break }
    }

    if (-not $hasMnMStop) {
        $newStopEntry = [PSCustomObject]@{
            hooks = @([PSCustomObject]@{ type = 'command'; command = $stopCmd })
        }
        $settingsObj.hooks.Stop = @($settingsObj.hooks.Stop + $newStopEntry)
        Write-Step "  [+] added mnm Stop hook"
    } else {
        # Already wired: repair the command if it still points at the broken bare `bash`.
        $existingStop = @($settingsObj.hooks.Stop[$stopEntryIndex].hooks) | Where-Object { $_.command -like '*stop-loop.sh*' } | Select-Object -First 1
        if ($existingStop -and ($existingStop.command -ne $stopCmd)) {
            $existingStop.command = $stopCmd
            Write-Step "  [FIX] mnm Stop command repaired -> $stopCmd"
        } else {
            Write-Step "  [OK] mnm Stop already wired"
        }
    }

    # Save back with UTF-8 (no BOM)
    $newJson = $settingsObj | ConvertTo-Json -Depth 10
    [System.IO.File]::WriteAllText($settingsPath, $newJson, [System.Text.UTF8Encoding]::new($false))
    Write-Step "  [OK] settings.json merged with mnm hooks"
} catch {
    Write-Error-Step "settings.json merge failed: $($_.Exception.Message)"
    Write-Error-Step "Backup of pre-state: $settingsPath.pre-mnm-*.bak"
    exit 1
}

# =====================================================================
# Step 5: wire mnm OS-level git-hook into current repo (optional)
# =====================================================================
$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $repoRoot ".git"))) {
    # Fallback: try CWD
    $repoRoot = (Get-Location).Path
}

if (Test-Path (Join-Path $repoRoot ".git")) {
    Write-Step "git repo detected: $repoRoot"
    Write-Step "  wiring mnm pre-commit OS-level backstop"

    $githooksDir = Join-Path $repoRoot ".githooks"
    $srcHook = Join-Path $mnmRoot ".githooks\pre-commit"
    $dstHook = Join-Path $githooksDir "pre-commit"

    if (-not (Test-Path $githooksDir)) {
        New-Item -ItemType Directory -Force -Path $githooksDir | Out-Null
    }
    if (-not (Test-Path $srcHook)) {
        Write-Error-Step "mnm .githooks/pre-commit missing: $srcHook"
        exit 1
    }

    # Backup existing
    if (Test-Path $dstHook) {
        $bak = "$dstHook.pre-mnm-$(Get-Date -Format 'yyyyMMdd-HHmmss').bak"
        Copy-Item $dstHook $bak -Force
        Write-Step "  [BAK] $dstHook -> $bak"
    }
    Copy-Item $srcHook $dstHook -Force

    # Set git hooksPath to .githooks/ (per-repo)
    & git -C $repoRoot config core.hooksPath .githooks 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Error-Step "git config core.hooksPath failed"
        exit 1
    }
    Write-Step "  [OK] git config core.hooksPath = .githooks (per-repo)"
    Write-Step "  [OK] .githooks/pre-commit deployed (refuses commit unless DONE verdict)"
} else {
    Write-Step "  [SKIP] no .git directory; git-hook backstop not installed"
    Write-Step "  Run from inside a git repo to enable OS-layer enforcement"
}

# =====================================================================
# Step 6: verify install
# =====================================================================
Write-Step "verification"

$missingSkills = @()
foreach ($s in $mnmSkills) {
    $inClaude = Test-Path (Join-Path $env:USERPROFILE ".claude\skills\$s\SKILL.md")
    $inAgents = Test-Path (Join-Path $env:USERPROFILE ".agents\skills\$s\SKILL.md")
    if (-not ($inClaude -and $inAgents)) {
        $missingSkills += $s
    }
}
if ($missingSkills.Count -eq 0) {
    Write-Step "  [OK] all 5 mnm skills discoverable (Claude + Codex + OpenCode)"
} else {
    Write-Error-Step "missing skills: $($missingSkills -join ', ')"
    exit 1
}

# Verify hook wiring (path-pattern match, robust to formatting changes)
if (Test-Path $settingsPath) {
    $content = Get-Content $settingsPath -Raw
    if ($content -match 'pretooluse-protect\.sh' -and $content -match 'stop-loop\.sh') {
        Write-Step "  [OK] settings.json contains mnm hooks (PreToolUse + Stop)"
    } else {
        Write-Step "  [WARN] settings.json does NOT contain mnm hooks. Manual fix needed (see README §omO+mnm)."
    }
}

# --- 2026-10-04 update: 3-layer enforcement verification ---
# (L2 mnm source, L3 .githooks/pre-commit, L4 omO bridge via ~/.claude/settings.json)
# 2026-10-01 policy had 5 layers including L1 mnm-force OpenCode plugin; that layer was
# removed on 2026-10-04 because (a) OpenCode 1.18.34 silently rejected absolute-path
# plugin entries (issue #9434), and (b) omO 5.1.10's claude_code.hooks bridge
# (dist/index.js:136426 -> createClaudeCodeHooksHook at line 97805) provides
# the same enforcement with 64+ TUI-log spawn traces confirming it works.

# Check 5: 3-layer enforcement -- L1 mnm-force plugin is intentionally NOT
# required (see commit 2e26f4e). We verify its absence + L4 wiring instead.
$cfgPath = Join-Path $repoRoot "opencode.jsonc"
if (Test-Path $cfgPath) {
    $cfgContent = Get-Content $cfgPath -Raw
    $hasL1 = $cfgContent -match 'mnm-force'
    if ($hasL1) {
        Write-Step "  [WARN] opencode.jsonc still has mnm-force entry. L1 was removed 2026-10-04 (commit 2e26f4e). The plugin was 0% working -- absolute path rejected by OpenCode 1.18.34 (issue #9434). Run scripts/sync-all.ps1 to sync project -> user config."
    } else {
        Write-Step "  [OK] opencode.jsonc has no mnm-force entry (L1 removed; L4 omO bridge is the active enforcement)"
    }
} else {
    Write-Step "  [SKIP] opencode.jsonc not found at $cfgPath"
}

# Check 6: core.hooksPath = .githooks (L3 OS-level backstop)
if (Test-Path (Join-Path $repoRoot ".git")) {
    $currentHooksPath = & git -C $repoRoot config --get core.hooksPath 2>&1
    if ($currentHooksPath -eq ".githooks") {
        Write-Step "  [OK] git core.hooksPath = .githooks (L3 commit gate active)"
    } else {
        Write-Step "  [WARN] git core.hooksPath is '$currentHooksPath' (expected '.githooks'). Commit-time gate will not fire."
    }
}

# Check 7 (REMOVED 2026-10-04): mnm-force plugin self-test.
# L1 mnm-force plugin was removed in commit 2e26f4e; the test file is no
# longer in the repo. To verify L4 (omO bridge) instead, run:
#   bash $env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\scripts\mnm_start.sh <task> L
#   # ... attempt frozen file write via Edit/Write tool in TUI ...
#   cat .mnm/verdict.log
#   bash $env:USERPROFILE\.make-no-mistakes\skills\make-no-mistakes\hooks\stop-loop.sh
Write-Step "  [INFO] L1 self-test removed (L1 plugin deleted 2026-10-04). Verify L4 via: cat .mnm/verdict.log after mnm_start.sh + a frozen file write attempt."

Write-Step ""
Write-Step ""
Write-Step "============================================"
Write-Step "make-no-mistakes installation complete."
Write-Step ""
Write-Step "Activated layers (per HANDOVER_2026-10-04-l1-survival-and-omo-bridge.md):"
Write-Step "  L2 mnm source:           $mnmRoot\ (untouched from upstream v0.13.0; 18+ scripts + 3 hook scripts + 5 skills)"
Write-Step "  L3 OS git-hook:          .githooks/pre-commit (DONE-verdict-gated commits; requires 'git config core.hooksPath .githooks')"
Write-Step "  L4 omO bridge:           ~/.claude\settings.json hook entries (PreToolUse + Stop) -> mnm\pretooluse-protect.sh + mnm\stop-loop.sh, dispatched by omO 5.1.10 createClaudeCodeHooksHook"
Write-Step ""
Write-Step "E2E test (in a test repo):"
Write-Step "  bash $mnmRoot\skills\make-no-mistakes\scripts\mnm_start.sh my-task M"
Write-Step "  # ... work on the task ... "
Write-Step "  bash $mnmRoot\skills\make-no-mistakes\scripts\log_verdict.sh terminal my-task <hash> DONE 'done'"
Write-Step "  git commit -m 'task complete'  # should pass"
Write-Step ""
Write-Step "Escape hatch (with audit log): MNM_OVERRIDE=reason git commit ..."
Write-Step ""
Write-Step "OpenCode restart required to pick up new hooks + skills."
Write-Step "============================================"