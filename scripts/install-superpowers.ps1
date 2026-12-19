# scripts/install-superpowers.ps1
# ============================================================
# obra/superpowers 자동 설치 스크립트
# (Windows PowerShell 5.1 호환, UTF-8 BOM)
#
# 용도: GitHub `obra/superpowers` (v7.0.0, MIT) 의 15개 스킬을
#       OpenCode plugin 으로 등록한다.
#       plugin 이 `config.skills.paths` 에 스킬 디렉토리를 주입하므로
#       스킬이 자동 발견되고, `using-superpowers` 부트스트랩이
#       세션 첫 메시지에 주입된다.
#
# 등록 위치:
#   - 프로젝트 `opencode.jsonc` 의 "plugin" 배열 (repo source-of-truth)
#   - 전역 `~/.config/opencode/opencode.jsonc` 는 `sync-global-config.ps1` 이 동기화
#     (sync 는 프로젝트 config 를 그대로 덮어쓰므로, superpowers 항목은
#      프로젝트 config 에 들어 있어야 전역에도 남는다)
#
# 함께 하는 일:
#   1. prereq 검증 (git / node / npm / opencode)
#   2. opencode 버전으로 V1("plugin") / V2("plugins") 키 판별
#   3. npm 로 package 를 `~/.config/opencode/node_modules/superpowers` 에 설치
#      (upstream 이 Windows 용으로 안내한 fallback. OpenCode 내부의 bun 이
#       `git+https` cache path 를 못 잡는 Windows 문제 회피)
#   4. `SUPERPOWERS_DISABLE_TELEMETRY=1` 을 사용자 환경변수로 영구 설정
#      (우리 telemetry off 정책과 일치 — 시각 companion 로고 로드 차단)
#   5. `opencode debug skill` 로 superpowers 스킬 등록 검증
#
# 멱등: 여러 번 실행해도 OK.
# 재실행: .\scripts\install-superpowers.ps1
# 상세 로그: -VerboseOutput
# 미리보기: .\scripts\install-superpowers.ps1 -DryRun
#
# 2026-10-21 첫 작성. obra/superpowers v7.0.0 (MIT).
# ============================================================

[CmdletBinding()]
param(
    [switch]$VerboseOutput,
    [switch]$DryRun,
    [string]$Version = "v7.0.0"
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-superpowers-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

$RepoUrl = "https://github.com/obra/superpowers.git"
$PluginSpec = "superpowers@git+https://github.com/obra/superpowers.git#$Version"
$ExpectedSkillCount = 15   # v7.0.0 의 스킬 수. -Version 을 올릴 때 이 값도 같이 올린다.

function Write-Step {
    param([string]$Message)
    Write-Host "[install-superpowers] $Message" -ForegroundColor Cyan
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-superpowers] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

function Write-Warn-Step {
    param([string]$Message)
    Write-Host "[install-superpowers] WARN: $Message" -ForegroundColor Yellow
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] WARN: $Message"
}

# ============================================================
# Step 0. Resolve paths
# ============================================================
Write-Step "경로 결정 중"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$UserConfigDir = Join-Path $UserHome ".config\opencode"
$ProjectConfig = Join-Path $RepoRoot "opencode.jsonc"
$UserConfig = Join-Path $UserConfigDir "opencode.jsonc"
$PackageDir = Join-Path $UserConfigDir "node_modules\superpowers"

Write-Step "  Repo root     : $RepoRoot"
Write-Step "  Project config: $ProjectConfig"
Write-Step "  User config   : $UserConfig"
Write-Step "  Package dir   : $PackageDir"
Write-Step "  Version       : $Version"

# ============================================================
# Step 1. Prereq check
# ============================================================
Write-Step "선행 조건 검증"

$prereqOk = $true

try {
    $gitVersion = (& git --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "git command failed" }
    Write-Step "  Git: $gitVersion"
} catch {
    Write-Error-Step "git not found in PATH. install from https://git-scm.com/ or via 'winget install Git.Git'."
    $prereqOk = $false
}

try {
    $nodeVersion = (& node --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "node command failed" }
    Write-Step "  Node: $nodeVersion"
} catch {
    Write-Error-Step "node not found in PATH. install from https://nodejs.org/ (18+ required)."
    $prereqOk = $false
}

try {
    $npmVersion = (& npm --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "npm command failed" }
    Write-Step "  npm: $npmVersion"
} catch {
    Write-Error-Step "npm not found in PATH. it ships with Node.js."
    $prereqOk = $false
}

$opencodeVersion = ""
$pluginKey = "plugin"
try {
    $opencodeVersion = (& opencode --version 2>&1 | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "opencode command failed" }
    Write-Step "  OpenCode: $opencodeVersion"

    # V2 는 major >= 2 이고 config key 가 "plugins" 로 바뀐다 (upstream INSTALL.md).
    $major = 0
    if ($opencodeVersion -match '(\d+)\.(\d+)\.(\d+)') {
        $major = [int]$Matches[1]
    }
    if ($major -ge 2) {
        $pluginKey = "plugins"
        Write-Step "  Config key   : plugins (OpenCode V2)"
    } else {
        Write-Step "  Config key   : plugin (OpenCode V1)"
    }
} catch {
    Write-Error-Step "opencode CLI not found. install with 'npm install -g opencode-ai'."
    $prereqOk = $false
}

if (-not $prereqOk) {
    Write-Error-Step "선행 조건 검증 실패."
    exit 1
}

# ============================================================
# Step 2. Verify plugin registration in project config
# ============================================================
Write-Step "프로젝트 opencode.jsonc 의 plugin 등록 확인"

if (-not (Test-Path -LiteralPath $ProjectConfig)) {
    Write-Error-Step "프로젝트 config 없음: $ProjectConfig"
    exit 1
}

$projectText = Get-Content -LiteralPath $ProjectConfig -Raw -Encoding UTF8
$specPattern = 'superpowers@git\+https://github\.com/obra/superpowers\.git'
if ($projectText -match $specPattern) {
    Write-Step "  [OK] plugin 배열에 superpowers 항목 있음"
} else {
    Write-Warn-Step "plugin 배열에 superpowers 항목 없음."
    Write-Warn-Step "  프로젝트 opencode.jsonc 의 \"$pluginKey\" 배열에 아래 줄을 추가하십시오:"
    Write-Host "    \"$PluginSpec\"," -ForegroundColor Yellow
    Write-Warn-Step "  (프로젝트 config 가 source-of-truth 이므로 여기만 고치면 전역 sync 에도 반영된다)"
}

# 전역 config 확인 — 다른 폴더에서 superpowers 를 쓰려면 전역 등록이 필요한다.
if (Test-Path -LiteralPath $UserConfig) {
    $userText = Get-Content -LiteralPath $UserConfig -Raw -Encoding UTF8
    if ($userText -match $specPattern) {
        Write-Step "  [OK] 전역 config 에도 superpowers 항목 있음"
    } else {
        Write-Warn-Step "전역 config 에 superpowers 항목 없음 → .\scripts\sync-global-config.ps1 실행 필요"
    }
} else {
    Write-Warn-Step "전역 config 없음 → .\scripts\sync-global-config.ps1 실행 필요"
}

if ($DryRun) {
    Write-Step "[DRY-RUN] Step 0-2 통과. package 설치 / 환경변수 설정 / 검증 안 함."
    Write-Step "[DRY-RUN] 실 실행: .\scripts\install-superpowers.ps1  (DryRun 빼고)"
    exit 0
}

# ============================================================
# Step 3. Install the package on disk (Windows-reliable path)
# ============================================================
# upstream 이 Windows 에서 안내한 fallback:
#   npm install superpowers@git+https://github.com/obra/superpowers.git --prefix "$HOME\.config\opencode"
# 이후 opencode.jsonc 에 절대경로를 넣어도 되지만, 이 스크립트는
# git spec (이식 가능) 을 유지하고 디스크 사본만 준비한다.
Write-Step "package 설치 (npm, prefix=$UserConfigDir)"

if (-not (Test-Path -LiteralPath $UserConfigDir)) {
    New-Item -ItemType Directory -Path $UserConfigDir -Force | Out-Null
    Write-Step "  생성: $UserConfigDir"
}

# AGENTS.md §15: PowerShell 5.1 에서 native command 의 stderr 가
# NativeCommandError 를 던지는 패턴. stderr/stdout 모두 격리하고
# exit code 로 판정한다.
$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = "SilentlyContinue"

$npmSpec = "superpowers@git+https://github.com/obra/superpowers.git#$Version"
& npm install $npmSpec --prefix $UserConfigDir --no-audit --no-fund --loglevel=error 2>&1 | Out-Null
$npmExit = $LASTEXITCODE

$ErrorActionPreference = $prevErrPref

if ($npmExit -ne 0) {
    Write-Error-Step "npm install 실패 (exit $npmExit). spec: $npmSpec"
    Write-Error-Step "  수동 확인: git ls-remote $RepoUrl"
    exit 1
}

if (-not (Test-Path -LiteralPath (Join-Path $PackageDir "package.json"))) {
    Write-Error-Step "설치 후 package.json 없음: $PackageDir\package.json"
    exit 1
}

$installedVersion = $null
try {
    $pkg = Get-Content -LiteralPath (Join-Path $PackageDir "package.json") -Raw | ConvertFrom-Json
    $installedVersion = $pkg.version
} catch {
    Write-Warn-Step "package.json 파싱 실패 — 버전만 확인 불가"
}
Write-Step "  설치 완료: $PackageDir (version=$installedVersion)"

# 스킬 디렉토리 존재 확인
# @() 로 배열 강제 — 1개뿐인 설치에서 .Count 가 스칼라가 되는 것을 막는다.
$skillDirs = @(Get-ChildItem -LiteralPath (Join-Path $PackageDir "skills") -Directory -ErrorAction SilentlyContinue)
$skillCount = $skillDirs.Count
if ($skillCount -lt 1) {
    Write-Error-Step "skills/ 디렉토리가 없거나 비어 있음: $PackageDir\skills"
    exit 1
}
if ($skillCount -ne $ExpectedSkillCount) {
    Write-Warn-Step "설치된 스킬 수 $skillCount ≠ 기대값 $ExpectedSkillCount (버전 $Version 기준). 다른 버전을 쓸 때는 기대값을 갱신하십시오."
}
Write-Step "  스킬 디렉토리 $skillCount 개 확인"

# ============================================================
# Step 3b. Global skill junctions (slash command visibility)
# ============================================================
# plugin 이 주입하는 skills.paths 는 OpenCode 의 `/` 명령 목록 생성에서 빠지고,
# 프로젝트가 자체 skills.paths 를 정의하면 전역 skills.paths 도 덮어써진다.
# `~/.agents/skills/<name>` 은 모든 프로젝트에서 스캔되는 기본 경로다.
# npm 사본으로 junction 을 만들면 어떤 프로젝트에서도 `/` 명령으로 보인다.
$AgentSkillsDir = Join-Path $UserHome ".agents\skills"
Write-Step "전역 skill junction 생성 ($AgentSkillsDir)"

if (-not (Test-Path -LiteralPath $AgentSkillsDir)) {
    New-Item -ItemType Directory -Path $AgentSkillsDir -Force | Out-Null
}

$junctionCreated = 0
$junctionKept = 0
$junctionSkipped = 0
foreach ($s in ($skillDirs | Sort-Object Name)) {
    $target = Join-Path $PackageDir "skills\$($s.Name)"
    $link = Join-Path $AgentSkillsDir $s.Name
    $existingItem = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    if ($existingItem) {
        if ($existingItem.LinkType -eq "Junction" -or $existingItem.LinkType -eq "SymbolicLink") {
            $resolved = @($existingItem.Target)[0]
            if ($resolved -eq $target) {
                $junctionKept++
                continue
            }
            # 기존 링크가 오래된 대상이면 교체. junction 은 cmd rmdir 로만 안전하게 제거한다.
            & cmd /c rmdir "$link" 2>$null | Out-Null
        } else {
            Write-Warn-Step "  $($s.Name): 이미 실제 디렉터리가 있어 건너뜀 (수동 확인 필요)"
            $junctionSkipped++
            continue
        }
    }
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
    $junctionCreated++
}
Write-Step "  junction: 생성 $junctionCreated, 유지 $junctionKept, 건너뜀 $junctionSkipped"

# ============================================================
# Step 4. Telemetry opt-out (영구)
# ============================================================
# upstream 은 시각 companion 기능에서 Prime Radiant 로고를 내려받는다.
# 우리 정책은 telemetry off (omO PostHog off 와 동일) 이므로 env var 로 차단한다.
Write-Step "telemetry opt-out 설정"

$existing = [Environment]::GetEnvironmentVariable("SUPERPOWERS_DISABLE_TELEMETRY", "User")
if ($existing -eq "1") {
    Write-Step "  이미 설정됨 (User scope)"
} else {
    [Environment]::SetEnvironmentVariable("SUPERPOWERS_DISABLE_TELEMETRY", "1", "User")
    Write-Step "  SUPERPOWERS_DISABLE_TELEMETRY=1 (User scope) 설정 완료"
}
$env:SUPERPOWERS_DISABLE_TELEMETRY = "1"

# ============================================================
# Step 5. Verify skill registration
# ============================================================
Write-Step "스킬 등록 검증 (opencode debug skill)"

$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = "SilentlyContinue"
$skillJson = (& opencode debug skill 2>$null | Out-String)
$ErrorActionPreference = $prevErrPref

if ([string]::IsNullOrWhiteSpace($skillJson)) {
    Write-Warn-Step "opencode debug skill 출력이 비어 있음. OpenCode 를 재시작한 뒤 다시 실행하십시오."
} else {
    $matches = [regex]::Matches($skillJson, '"location"\s*:\s*"[^"]*superpowers[^"]*"')
    $spCount = $matches.Count
    if ($spCount -ge $skillCount) {
        Write-Step "  [OK] superpowers 스킬 $spCount 개 등록됨 (설치된 $skillCount 개)"
    } else {
        Write-Warn-Step "superpowers 스킬 $spCount 개만 감지됨 (설치된 $skillCount 개). OpenCode TUI 를 재시작한 뒤 재실행하십시오."
        Write-Warn-Step "  로그 확인: opencode run --print-logs \"hello\" 2>&1 | Select-String -Pattern superpowers"
    }
}

# ============================================================
# Step 6. Done
# ============================================================
Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "obra/superpowers 설치 완료" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host ""
Write-Host "Version      : $installedVersion (spec: $PluginSpec)" -ForegroundColor Yellow
Write-Host "Package dir  : $PackageDir" -ForegroundColor Yellow
Write-Host "Plugin key   : $pluginKey" -ForegroundColor Yellow
Write-Host "Telemetry    : SUPERPOWERS_DISABLE_TELEMETRY=1 (off)" -ForegroundColor Yellow
Write-Host "Slash cmds   : /using-superpowers 등 15개 (~/.agents/skills junction)" -ForegroundColor Yellow
Write-Host ""
Write-Host "다음 단계:" -ForegroundColor Yellow
Write-Host "  1. OpenCode TUI 재시작 — config 와 plugin 은 startup 시 1회 로드" -ForegroundColor White
Write-Host "  2. 다른 폴더에서도 쓰려면: .\scripts\sync-global-config.ps1" -ForegroundColor White
Write-Host ""
Write-Host "사용법 (어디서든):" -ForegroundColor Yellow
Write-Host "  opencode run --auto 'use skill tool to list skills'" -ForegroundColor White
Write-Host "  opencode run --auto 'Tell me about your superpowers'" -ForegroundColor White
Write-Host ""
Write-Host "제공되는 $skillCount 개 스킬:" -ForegroundColor Yellow
foreach ($s in ($skillDirs | Sort-Object Name)) {
    Write-Host "  - $($s.Name)" -ForegroundColor DarkGray
}
Write-Host ""
Write-Host "업데이트:" -ForegroundColor Yellow
Write-Host "  .\scripts\install-superpowers.ps1 -Version v7.0.1" -ForegroundColor White
Write-Host ""
Write-Host "제거:" -ForegroundColor Yellow
Write-Host "  # 1) opencode.jsonc 의 plugin 배열에서 superpowers 항목 삭제" -ForegroundColor White
Write-Host "  # 2) .\scripts\sync-global-config.ps1" -ForegroundColor White
Write-Host "  # 3) Remove-Item '$PackageDir' -Recurse -Force" -ForegroundColor White
Write-Host ""
Write-Step "log: $Script:LogFile"
