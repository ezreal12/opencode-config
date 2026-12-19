# scripts/install-mattpocock-skills.ps1
# ============================================================
# mattpocock/skills 자동 설치 스크립트
# (Windows PowerShell 5.1 호환, UTF-8 BOM)
#
# 용도: GitHub `mattpocock/skills` (v1.3.1, MIT) 의
#       engineering 20개 + productivity 7개 = 27개 skill 을
#       user-level `~/.config/opencode/skills/mattpocock-skills/` 로 복사.
#       OpenCode 가 startup 시 자동 스캔하여 어떤 cwd 에서도 사용 가능.
#
# - Git 필요 (clone + fetch)
# - OpenCode 필요 (skill 자동 스캔 + invocation)
# - Network 필요 (최초 clone; 이후 offline 가능)
#
# 멱등: 여러 번 실행해도 OK. 같은 version 이고 source 가 더 오래됐으면 SKIP.
# 재실행: .\scripts\install-mattpocock-skills.ps1
# 상세 로그: -VerboseOutput
# Smoke test: .\scripts\install-mattpocock-skills.ps1 -DryRun  (Step 0-1 만 실행)
#
# 이름 충돌: `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`
# 에 같은 이름의 skill 이 이미 있으면 그 항목은 복사하지 않는다 (OpenCode 가
# 같은 name 을 두 번 등록하는 것을 피한다). 강제로 복사하려면 -IncludeCollisions.
#
# 2026-10-26 첫 작성. mattpocock/skills v1.3.1.
# ============================================================

[CmdletBinding()]
param(
    [switch]$VerboseOutput,
    [string]$Version = "v1.3.1",
    [switch]$DryRun,
    [switch]$IncludeCollisions
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-mattpocock-skills-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

function Write-Step {
    param([string]$Message)
    Write-Host "[install-mattpocock-skills] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-mattpocock-skills] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# skill 이름 -> 이미 설치된 위치. target 밖의 SKILL.md 를 재귀 탐색한다.
function Get-InstalledSkillNames {
    param([string[]]$Roots, [string]$ExcludePrefix)

    $map = @{}
    foreach ($root in $Roots) {
        if (-not (Test-Path -LiteralPath $root)) { continue }
        $files = Get-ChildItem -LiteralPath $root -Filter "SKILL.md" -Recurse -File -ErrorAction SilentlyContinue
        foreach ($file in $files) {
            if ($ExcludePrefix -and $file.FullName.StartsWith($ExcludePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
                continue
            }
            $name = Split-Path -Leaf (Split-Path -Parent $file.FullName)
            if (-not $map.ContainsKey($name)) {
                $map[$name] = $file.FullName
            }
        }
    }
    return $map
}

# ============================================================
# Step 0. Resolve paths
# ============================================================
Write-Step "경로 결정 중"

$CloneDir = Join-Path $env:USERPROFILE ".mattpocock-skills"
$GlobalSkillsDir = Join-Path $env:USERPROFILE ".config\opencode\skills"
$TargetDir = Join-Path $GlobalSkillsDir "mattpocock-skills"
$BackupRoot = Join-Path $env:USERPROFILE ".opencode-skill-backups"
$Categories = @("engineering", "productivity")
$Categories = @("engineering", "productivity")

Write-Step "  Clone    : $CloneDir"
Write-Step "  Target   : $TargetDir"
Write-Step "  Backup   : $BackupRoot (skills scan 밖)"
Write-Step "  Version  : $Version"

# ============================================================
# Step 1. Prereq check
# ============================================================
Write-Step "선행 조건 검증"

try {
    $gitVersion = & git --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git command failed" }
    Write-Step "  Git: $gitVersion"
} catch {
    Write-Error-Step "git not found in PATH. install from https://git-scm.com/ or via 'winget install Git.Git'."
    exit 1
}

try {
    $ocVersion = & opencode --version 2>&1 | Select-Object -First 1
    if ($LASTEXITCODE -ne 0) { throw "opencode command failed" }
    Write-Step "  OpenCode: $ocVersion"
} catch {
    Write-Error-Step "opencode CLI not found. install with '.\scripts\install-opencode.ps1' or 'npm install -g opencode-ai'."
    exit 1
}

if ($DryRun) {
    Write-Step "[DRY-RUN] Step 0-1 통과. 실제 clone/복사 안 함."
    Write-Step "[DRY-RUN] 실 실행: .\scripts\install-mattpocock-skills.ps1  (DryRun 빼고)"
    exit 0
}

# ============================================================
# Step 2. Clone or update source
# ============================================================
Write-Step "Source clone (version $Version)"

$RepoUrl = "https://github.com/mattpocock/skills.git"

# git 의 stderr 출력이 NativeCommandError 를 던지는 문제 회피 (AGENTS.md §15 와 동일 패턴)
$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = "SilentlyContinue"

if (Test-Path -LiteralPath (Join-Path $CloneDir ".git")) {
    Write-Step "  기존 clone 발견: $CloneDir"
    Write-Step "  fetch + checkout $Version (idempotent)"
    & git -C $CloneDir fetch --tags --prune 2>&1 | Out-Null
    & git -C $CloneDir checkout $Version 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Step "  tag $Version not found, falling back to main"
        & git -C $CloneDir checkout main 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            & git -C $CloneDir pull --ff-only 2>&1 | Out-Null
        }
    }
    Write-Step "  checkout 완료: $Version (또는 main fallback)"
} else {
    Write-Step "  새 clone 시작 (shallow, --depth 1 --branch $Version)"
    & git clone --depth 1 --branch $Version $RepoUrl $CloneDir 2>&1 | Out-Null
    if (-not (Test-Path -LiteralPath (Join-Path $CloneDir ".git"))) {
        $ErrorActionPreference = $prevErrPref
        Write-Error-Step "git clone failed: $CloneDir/.git 없음"
        exit 1
    }
    Write-Step "  clone 완료: $CloneDir"
}

$ErrorActionPreference = $prevErrPref

# ============================================================
# Step 3. Collect upstream skills
# ============================================================
Write-Step "upstream skill 수집"

$sourceSkills = @()
foreach ($category in $Categories) {
    $categoryDir = Join-Path $CloneDir "skills\$category"
    if (-not (Test-Path -LiteralPath $categoryDir)) {
        Write-Error-Step "skills/$category 디렉토리가 없습니다: $categoryDir"
        Write-Error-Step "  mattpocock/skills repo 구조가 변경되었을 수 있습니다. version=$Version 확인."
        exit 1
    }
    foreach ($dir in (Get-ChildItem -LiteralPath $categoryDir -Directory)) {
        $skillMd = Join-Path $dir.FullName "SKILL.md"
        if (Test-Path -LiteralPath $skillMd) {
            $sourceSkills += [pscustomobject]@{
                Category = $category
                Name     = $dir.Name
                Source   = $dir.FullName
            }
        }
    }
}

if ($sourceSkills.Count -eq 0) {
    Write-Error-Step "upstream 에서 SKILL.md 를 하나도 찾지 못했습니다."
    exit 1
}

Write-Step "  발견: $($sourceSkills.Count)개 skill"

# ============================================================
# Step 4. Detect name collisions
# ============================================================
Write-Step "이름 충돌 검사"

$collisionRoots = @(
    $GlobalSkillsDir,
    (Join-Path $env:USERPROFILE ".claude\skills"),
    (Join-Path $env:USERPROFILE ".agents\skills")
)

$existing = Get-InstalledSkillNames -Roots $collisionRoots -ExcludePrefix $TargetDir

$toInstall = @()
$skipped = @()
foreach ($skill in $sourceSkills) {
    if (-not $IncludeCollisions -and $existing.ContainsKey($skill.Name)) {
        $skipped += [pscustomobject]@{ Name = $skill.Name; Existing = $existing[$skill.Name] }
    } else {
        $toInstall += $skill
    }
}

if ($skipped.Count -gt 0) {
    Write-Step "  같은 이름의 skill 이 이미 있어 건너뜀: $($skipped.Count)개"
    foreach ($s in $skipped) {
        Write-Step "    - $($s.Name)  (기존: $($s.Existing))"
    }
    Write-Step "  현재 version 을 강제로 덮으려면 -IncludeCollisions 사용."
} else {
    Write-Step "  충돌 없음."
}

# ============================================================
# Step 5. Sync to user-level skills/
# ============================================================
Write-Step "User-level skill 동기화"

if (-not (Test-Path -LiteralPath $GlobalSkillsDir)) {
    New-Item -ItemType Directory -Path $GlobalSkillsDir -Force | Out-Null
    Write-Step "  생성: $GlobalSkillsDir"
}

$markerPath = Join-Path $TargetDir ".version"
$sourceMtime = (Get-Item -LiteralPath $CloneDir).LastWriteTime
$shouldCopy = $true

if ((Test-Path -LiteralPath $markerPath) -and (Test-Path -LiteralPath $TargetDir)) {
    $installedVersion = (Get-Content -LiteralPath $markerPath -Raw).Trim()
    $targetMtime = (Get-Item -LiteralPath $TargetDir).LastWriteTime
    if ($installedVersion -eq $Version -and $sourceMtime -le $targetMtime) {
        Write-Step "  이미 최신 ($installedVersion). SKIP."
        $shouldCopy = $false
    } else {
        Write-Step "  새 version 또는 source 변경 감지. 재설치."
    }
}

if ($shouldCopy) {
    if (Test-Path -LiteralPath $TargetDir) {
        if (-not (Test-Path -LiteralPath $BackupRoot)) {
            New-Item -ItemType Directory -Path $BackupRoot -Force | Out-Null
        }
        $bakName = Join-Path $BackupRoot ("mattpocock-skills.bak.{0:yyyyMMdd-HHmmss}" -f (Get-Date))
        Move-Item -LiteralPath $TargetDir -Destination $bakName
        Write-Step "  백업 생성: $bakName"
        $baks = Get-ChildItem -LiteralPath $BackupRoot -Filter "mattpocock-skills.bak.*" -Directory |
            Sort-Object LastWriteTime -Descending
        if ($baks.Count -gt 3) {
            $baks | Select-Object -Skip 3 | ForEach-Object {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force
                Write-Step "  오래된 백업 삭제: $($_.Name)"
            }
        }
    }

    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

    foreach ($skill in $toInstall) {
        $dstDir = Join-Path $TargetDir "skills\$($skill.Category)\$($skill.Name)"
        New-Item -ItemType Directory -Path (Split-Path -Parent $dstDir) -Force | Out-Null
        Copy-Item -LiteralPath $skill.Source -Destination $dstDir -Recurse -Force
    }

    Set-Content -LiteralPath $markerPath -Value $Version -Encoding utf8
    Write-Step "  복사 완료: $($toInstall.Count)개 skill -> $TargetDir\skills\<category>\<name>"
}

# ============================================================
# Step 6. Verify
# ============================================================
Write-Step "설치 검증"

$installedSkillMd = @(Get-ChildItem -LiteralPath (Join-Path $TargetDir "skills") -Filter "SKILL.md" -Recurse -File)
$installedCount = $installedSkillMd.Count

if ($installedCount -lt 1) {
    Write-Error-Step "설치된 SKILL.md 가 없습니다: $TargetDir\skills"
    exit 1
}

Write-Step "  검증: SKILL.md $installedCount 개 (이번 실행 복사 $($toInstall.Count) 개, 건너뜀 $($skipped.Count) 개)"

$firstSize = (Get-Item -LiteralPath $installedSkillMd[0].FullName).Length
if ($firstSize -lt 100) {
    Write-Error-Step "첫 SKILL.md 가 100 bytes 미만입니다: $($installedSkillMd[0].FullName)"
    exit 1
}
Write-Step "  검증: frontmatter 포함 확인 ($($installedSkillMd[0].Directory.Name), $firstSize bytes)"

$pluginJson = Join-Path $CloneDir ".claude-plugin\plugin.json"
if (Test-Path -LiteralPath $pluginJson) {
    $pluginVersion = (Get-Content -LiteralPath $pluginJson -Raw | ConvertFrom-Json).version
    Write-Step "  검증: .claude-plugin/plugin.json version=$pluginVersion (요청 $Version)"
} else {
    Write-Step "  [WARN] .claude-plugin/plugin.json 없음"
}

# ============================================================
# Step 7. Done
# ============================================================
Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "mattpocock/skills 설치 완료" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host ""
Write-Host "Source : $CloneDir (version $Version)" -ForegroundColor Yellow
Write-Host "Target : $TargetDir\skills\ (OpenCode 자동 스캔, $installedCount 개)" -ForegroundColor Yellow
Write-Host ""
Write-Host "다음 단계: OpenCode TUI 재시작 — startup 시 skill catalog reload" -ForegroundColor Yellow
Write-Host ""
Write-Host "사용법 (어디서든):" -ForegroundColor Yellow
Write-Host "  opencode run --auto 'grill me about this plan'" -ForegroundColor White
Write-Host "  opencode run --auto 'use the tdd skill for the checkout feature'" -ForegroundColor White
Write-Host "  opencode run --auto 'use the to-spec skill on this conversation'" -ForegroundColor White
Write-Host "  opencode run --auto 'use the code-review skill on the current diff'" -ForegroundColor White
Write-Host "  opencode run --auto 'use the setup-matt-pocock-skills skill'" -ForegroundColor White
Write-Host ""
Write-Host "업데이트:" -ForegroundColor Yellow
Write-Host "  .\scripts\install-mattpocock-skills.ps1              (핀 version 재적용)" -ForegroundColor White
Write-Host "  .\scripts\install-mattpocock-skills.ps1 -Version v1.4.0" -ForegroundColor White
Write-Host ""
Write-Host "제거:" -ForegroundColor Yellow
Write-Host "  Remove-Item '$TargetDir' -Recurse -Force" -ForegroundColor White
Write-Host "  Remove-Item '$CloneDir' -Recurse -Force  # source 도 제거" -ForegroundColor White
Write-Host ""
Write-Step "log: $Script:LogFile"
