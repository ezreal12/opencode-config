# scripts/install-pm-skills.ps1
# ============================================================
# product-on-purpose/pm-skills 자동 설치 스크립트
# (Windows PowerShell 5.1 호환, UTF-8 BOM)
#
# 용도: GitHub `product-on-purpose/pm-skills` (v2.33.0, Apache-2.0) 의
#       68개 skill + 6개 agent + 11개 command 를 user-level
#       `~/.config/opencode/skills/<name>/` (flat) + `~/.config/opencode/{agents,commands}/pm-skills/`
#       로 복사. OpenCode 가 startup 시 자동 스캔하여 어떤 cwd 에서도
#       "Use the prd skill" 같은 자연어 호출로 발동 가능하게 함.
#
# - Git 필요 (clone + fetch)
# - OpenCode 필요 (skill 자동 스캔 + invocation)
# - Network 필요 (최초 clone; 이후 offline 가능)
#
# 멱등: 여러 번 실행해도 OK. target mtime 이 source mtime 보다 오래됐으면 SKIP.
# 재실행: .\scripts\install-pm-skills.ps1
# 상세 로그: -VerboseOutput
# Smoke test: .\scripts\install-pm-skills.ps1 -DryRun  (Step 0-1 만 실행)
#
# 2026-10-03 첫 작성. product-on-purpose/pm-skills v2.33.0.
# 2026-10-03 fix: PowerShell 5.1 + git progress stderr 가 NativeCommandError 던지는
#                문제 fix (AGENTS.md §15 와 동일 패턴 — stderr/stdout 모두
#                SilentlyContinue 로 격리, .git ref 결과로 검증).
#                추가로 skill layout 을 nested (skills/<name>/SKILL.md) → flat
#                (~/.config/opencode/skills/<name>/SKILL.md) 변환하여
#                OpenCode 의 standard skill discovery 호환.

[CmdletBinding()]
param(
    [switch]$VerboseOutput,
    [string]$Version = "v2.33.0",
    [switch]$DryRun
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-pm-skills-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

function Write-Step {
    param([string]$Message)
    Write-Host "[install-pm-skills] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-pm-skills] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# Claude Code sub-agent frontmatter 는 `tools: Bash, Read, Grep` (단일 라인 문자열/
# 리스트) 형식을 쓰지만, OpenCode 는 `tools:` 를 tool-name → boolean 매핑(멀티라인)
# 으로 요구한다. OpenCode 는 시작 시 ~/.config/opencode/agents/ 아래 모든 .md 를
# 전역으로 검증하므로, 형식이 틀린 파일 하나가 모든 프로젝트에서 opencode CLI 를
# 깨뜨릴 수 있다. 이 함수는 그 단일 라인 형식을 OpenCode 호환 매핑으로 in-place
# 정규화한다. 이미 매핑 형식(멀티라인)이면 아무것도 하지 않는다 (idempotent).
function Normalize-AgentToolsFrontmatter {
    param([string]$FilePath)

    $lines = Get-Content -LiteralPath $FilePath
    if ($null -eq $lines) {
        return $false
    }
    # Get-Content 가 라인이 1개뿐인 파일에 대해 문자열(스칼라)을 반환하는 경우 대응
    if ($lines -is [string]) {
        $lines = @($lines)
    }

    # frontmatter 범위: 처음 2개의 '---' 라인
    $dashIndexes = @()
    for ($i = 0; $i -lt $lines.Count; $i++) {
        if ($lines[$i] -eq '---') {
            $dashIndexes += $i
            if ($dashIndexes.Count -eq 2) { break }
        }
    }
    if ($dashIndexes.Count -lt 2) {
        return $false
    }
    $fmStart = $dashIndexes[0]
    $fmEnd = $dashIndexes[1]

    $toolsLineIndex = -1
    $toolsValue = $null
    for ($i = $fmStart + 1; $i -lt $fmEnd; $i++) {
        if ($lines[$i] -match '^tools:\s*(.+)$') {
            $captured = $Matches[1].Trim()
            if ($captured.Length -gt 0) {
                $toolsLineIndex = $i
                $toolsValue = $captured
            }
            break
        }
    }

    # tools: 가 없거나, 이미 멀티라인 매핑(콜론 뒤에 값이 없음)이면 할 일 없음.
    if ($toolsLineIndex -eq -1) {
        return $false
    }

    # [Bash, Read, Grep] 형태의 대괄호 제거
    $raw = $toolsValue.Trim()
    if ($raw.StartsWith('[') -and $raw.EndsWith(']')) {
        $raw = $raw.Substring(1, $raw.Length - 2)
    }

    $toolNames = @()
    foreach ($tok in ($raw -split ',')) {
        $t = $tok.Trim()
        if ($t.Length -ge 2) {
            $isDoubleQuoted = $t.StartsWith('"') -and $t.EndsWith('"')
            $isSingleQuoted = $t.StartsWith("'") -and $t.EndsWith("'")
            if ($isDoubleQuoted -or $isSingleQuoted) {
                $t = $t.Substring(1, $t.Length - 2)
            }
        }
        $t = $t.Trim()
        if ($t.Length -gt 0) {
            $toolNames += $t
        }
    }

    if ($toolNames.Count -eq 0) {
        return $false
    }

    $newBlock = @("tools:")
    foreach ($name in $toolNames) {
        $newBlock += "  ${name}: true"
    }

    if ($toolsLineIndex -eq 0) {
        $before = @()
    } else {
        $before = $lines[0..($toolsLineIndex - 1)]
    }
    if ($toolsLineIndex -eq ($lines.Count - 1)) {
        $after = @()
    } else {
        $after = $lines[($toolsLineIndex + 1)..($lines.Count - 1)]
    }

    $newLines = @() + $before + $newBlock + $after
    Set-Content -LiteralPath $FilePath -Value $newLines -Encoding utf8

    return $true
}

# ============================================================
# Step 0. Resolve paths
# ============================================================
Write-Step "경로 결정 중"

$CloneDir = Join-Path $env:USERPROFILE ".pm-skills"
$GlobalSkillsDir = Join-Path $env:USERPROFILE ".config\opencode\skills"
$TargetDir = Join-Path $GlobalSkillsDir "pm-skills"

Write-Step "  Clone        : $CloneDir"
Write-Step "  Target (raw) : $TargetDir (nested, backup only)"
Write-Step "  Target (flat): $GlobalSkillsDir\<name>\SKILL.md (OpenCode standard)"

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
    Write-Error-Step "opencode CLI not found. install with 'npm install -g opencode-ai'."
    exit 1
}

if ($DryRun) {
    Write-Step "[DRY-RUN] Step 0-1 통과. 실제 clone/복사 안 함."
    Write-Step "[DRY-RUN] 실 실행: .\scripts\install-pm-skills.ps1  (DryRun 빼고)"
    exit 0
}

# ============================================================
# Step 2. Clone or update source
# ============================================================
Write-Step "Source clone (version $Version)"

$RepoUrl = "https://github.com/product-on-purpose/pm-skills.git"

# AGENTS.md §15 fix: git 의 stderr throw 가 NativeCommandError 던지는 패턴.
# Step 2 영역만 $ErrorActionPreference='SilentlyContinue' 로 격리 후 복원.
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

$SourceSkillsDir = Join-Path $CloneDir "skills"
if (-not (Test-Path -LiteralPath $SourceSkillsDir)) {
    Write-Error-Step "skills/ 디렉토리가 clone 안에 없습니다: $SourceSkillsDir"
    Write-Error-Step "  pm-skills repo 구조가 변경되었을 수 있습니다. version=$Version 확인."
    exit 1
}

# ============================================================
# Step 3. Copy to user-level skills/ (flat layout for OpenCode)
# ============================================================
Write-Step "User-level skill 동기화"

if (-not (Test-Path -LiteralPath $GlobalSkillsDir)) {
    New-Item -ItemType Directory -Path $GlobalSkillsDir -Force | Out-Null
    Write-Step "  생성: $GlobalSkillsDir"
}

# 3a. Backup raw nested layout (informational, not strictly needed)
$shouldCopyRaw = $true
if (Test-Path -LiteralPath $TargetDir) {
    $sourceMtime = (Get-Item -LiteralPath $CloneDir).LastWriteTime
    $targetMtime = (Get-Item -LiteralPath $TargetDir).LastWriteTime
    if ($sourceMtime -le $targetMtime) {
        Write-Step "  raw nested layout 이미 최신. SKIP."
        $shouldCopyRaw = $false
    } else {
        Write-Step "  새 버전 발견. raw nested layout 재설치."
    }
}

if ($shouldCopyRaw) {
    if (Test-Path -LiteralPath $TargetDir) {
        $bakName = "{0}.bak.{1:yyyyMMdd-HHmmss}" -f $TargetDir, (Get-Date)
        Move-Item -LiteralPath $TargetDir -Destination $bakName
        Write-Step "  백업 생성: $bakName"
        $baks = Get-ChildItem -LiteralPath $GlobalSkillsDir -Filter "pm-skills.bak.*" -Directory |
            Sort-Object LastWriteTime -Descending
        if ($baks.Count -gt 3) {
            $baks | Select-Object -Skip 3 | ForEach-Object {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force
                Write-Step "  오래된 백업 삭제: $($_.Name)"
            }
        }
    }

    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null

    # Copy raw nested layout (for users running lint tools in scripts/)
    Copy-Item -LiteralPath (Join-Path $CloneDir "skills") `
               -Destination (Join-Path $TargetDir "skills") -Recurse -Force
    Write-Step "  복사: skills/ (nested, 68개 SKILL.md — backup/reference)"

    # 3b. Flat layout — OpenCode standard skill discovery
    #     ~/.config/opencode/skills/<name>/SKILL.md for each of 68 names
    $skillDirs = Get-ChildItem -LiteralPath $SourceSkillsDir -Directory
    $flatCopied = 0
    foreach ($skill in $skillDirs) {
        $srcSkillMd = Join-Path $SourceSkillsDir "$($skill.Name)\SKILL.md"
        $dstDir = Join-Path $GlobalSkillsDir $skill.Name
        $dstSkillMd = Join-Path $dstDir "SKILL.md"
        if (Test-Path -LiteralPath $srcSkillMd) {
            New-Item -ItemType Directory -Path $dstDir -Force | Out-Null
            Copy-Item -LiteralPath $srcSkillMd -Destination $dstSkillMd -Force
            $flatCopied++
        }
    }
    Write-Step "  복사: flat layout ($flatCopied개 SKILL.md → $GlobalSkillsDir\<name>\)"

    # 3c. agents/ + commands/ to user-level
    $GlobalAgentsDir = Join-Path $env:USERPROFILE ".config\opencode\agents"
    if (-not (Test-Path -LiteralPath $GlobalAgentsDir)) {
        New-Item -ItemType Directory -Path $GlobalAgentsDir -Force | Out-Null
    }
    $pmAgentsDir = Join-Path $GlobalAgentsDir "pm-skills"
    if (Test-Path -LiteralPath $pmAgentsDir) {
        $pmAgentsDirMtime = (Get-Item -LiteralPath $pmAgentsDir).LastWriteTime
        $cloneAgentsMtime = (Get-Item -LiteralPath (Join-Path $CloneDir "agents")).LastWriteTime
        if ($cloneAgentsMtime -gt $pmAgentsDirMtime) {
            Remove-Item -LiteralPath $pmAgentsDir -Recurse -Force
        }
    }
    if (-not (Test-Path -LiteralPath $pmAgentsDir)) {
        Copy-Item -LiteralPath (Join-Path $CloneDir "agents") `
                   -Destination $pmAgentsDir -Recurse -Force
        Write-Step "  복사: agents/ (6개 pm-* agent) → $pmAgentsDir"
    } else {
        Write-Step "  agents/ 이미 최신. SKIP."
    }

    # tools: frontmatter 정규화 — Copy-Item 직후든 SKIP 경로든 매번 실행.
    # 이미 OpenCode 호환 매핑 형식이면 변경 없이 그대로 두는 no-op 이므로
    # 재실행해도 안전하다 (Claude Code 단일 라인 tools: 형식이 OpenCode 전역
    # startup 검증을 깨뜨리는 문제 재발 방지).
    $normalizedCount = 0
    if (Test-Path -LiteralPath $pmAgentsDir) {
        $agentMdFiles = Get-ChildItem -LiteralPath $pmAgentsDir -Filter "*.md" -Recurse -File
        foreach ($agentMd in $agentMdFiles) {
            $changed = Normalize-AgentToolsFrontmatter -FilePath $agentMd.FullName
            if ($changed) {
                $normalizedCount++
                if ($VerboseOutput) {
                    Write-Step "    정규화: $($agentMd.Name) (tools: → object-of-booleans)"
                }
            }
        }
    }
    Write-Step "  tools: frontmatter 정규화 완료 ($normalizedCount개 파일 수정)"

    $GlobalCommandsDir = Join-Path $env:USERPROFILE ".config\opencode\commands"
    if (-not (Test-Path -LiteralPath $GlobalCommandsDir)) {
        New-Item -ItemType Directory -Path $GlobalCommandsDir -Force | Out-Null
    }
    $pmCommandsDir = Join-Path $GlobalCommandsDir "pm-skills"
    if (Test-Path -LiteralPath $pmCommandsDir) {
        $pmCommandsDirMtime = (Get-Item -LiteralPath $pmCommandsDir).LastWriteTime
        $cloneCommandsMtime = (Get-Item -LiteralPath (Join-Path $CloneDir "commands")).LastWriteTime
        if ($cloneCommandsMtime -gt $pmCommandsDirMtime) {
            Remove-Item -LiteralPath $pmCommandsDir -Recurse -Force
        }
    }
    if (-not (Test-Path -LiteralPath $pmCommandsDir)) {
        Copy-Item -LiteralPath (Join-Path $CloneDir "commands") `
                   -Destination $pmCommandsDir -Recurse -Force
        Write-Step "  복사: commands/ (11개 workflow-*) → $pmCommandsDir"
    } else {
        Write-Step "  commands/ 이미 최신. SKIP."
    }

    Write-Step "  복사 완료: $TargetDir (raw) + flat layout + agents/ + commands/"
}

# ============================================================
# Step 4. Verify
# ============================================================
Write-Step "설치 검증"

# 4a. raw nested skills/ (68 expected)
$skillDirsRaw = Get-ChildItem -LiteralPath (Join-Path $TargetDir "skills") -Directory
$skillCountRaw = $skillDirsRaw.Count
if ($skillCountRaw -lt 60) {
    Write-Error-Step "raw nested skill 폴더가 60개 미만: $skillCountRaw 개 발견."
    exit 1
}
Write-Step "  검증: raw nested skills/ 안에 $skillCountRaw 개 디렉토리"

# 4b. flat layout (68 expected)
$flatSkills = Get-ChildItem -LiteralPath $GlobalSkillsDir -Filter "SKILL.md" -Recurse |
    Where-Object { $_.FullName -notlike "*\pm-skills\skills\*" }
$flatCount = $flatSkills.Count
Write-Step "  검증: flat layout SKILL.md count = $flatCount"

# 4c. agents/ (6 expected)
$pmAgentsDirGlobal = Join-Path $env:USERPROFILE ".config\opencode\agents\pm-skills"
$pmCommandsDirGlobal = Join-Path $env:USERPROFILE ".config\opencode\commands\pm-skills"
if (Test-Path -LiteralPath $pmAgentsDirGlobal) {
    $agentCount = (Get-ChildItem -LiteralPath $pmAgentsDirGlobal -Filter "*.md").Count
    Write-Step "  검증: agents/pm-skills/ 안에 $agentCount 개 .md (6개 기대)"
}
if (Test-Path -LiteralPath $pmCommandsDirGlobal) {
    $cmdCount = (Get-ChildItem -LiteralPath $pmCommandsDirGlobal -Filter "*.md").Count
    Write-Step "  검증: commands/pm-skills/ 안에 $cmdCount 개 .md (11개 기대)"
}

# 4d. .claude-plugin/plugin.json version
$pluginJson = Join-Path $CloneDir ".claude-plugin\plugin.json"
if (Test-Path -LiteralPath $pluginJson) {
    $pluginVersion = (Get-Content -LiteralPath $pluginJson -Raw | ConvertFrom-Json).version
    Write-Step "  검증: .claude-plugin/plugin.json version=$pluginVersion"
} else {
    Write-Step "  [WARN] .claude-plugin/plugin.json 없음"
}

# ============================================================
# Step 5. Done
# ============================================================
Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "product-on-purpose/pm-skills 설치 완료" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host ""
Write-Host "Source : $CloneDir (version $Version)" -ForegroundColor Yellow
Write-Host "Raw nested: $TargetDir\skills\ (backup/reference, 68개)" -ForegroundColor Yellow
Write-Host "Flat layout: $GlobalSkillsDir\<name>\SKILL.md (OpenCode 자동 스캔, $flatCount 개)" -ForegroundColor Yellow
Write-Host "agents   : $pmAgentsDirGlobal (6개)" -ForegroundColor Yellow
Write-Host "commands : $pmCommandsDirGlobal (11개)" -ForegroundColor Yellow
Write-Host ""
Write-Host "다음 단계: OpenCode TUI 재시작 — startup 시 skill catalog reload" -ForegroundColor Yellow
Write-Host ""
Write-Host "사용법 (어디서든):" -ForegroundColor Yellow
Write-Host "  opencode run --auto 'Use the prd skill to create requirements for my feature'" -ForegroundColor White
Write-Host "  opencode run --auto 'Use the lean-canvas skill'" -ForegroundColor White
Write-Host "  opencode run --auto 'Use the retrospective skill for last sprint'" -ForegroundColor White
Write-Host ""
Write-Host "업데이트:" -ForegroundColor Yellow
Write-Host "  .\scripts\install-pm-skills.ps1  (latest version 으로 재실행, -Version 으로 핀 가능)" -ForegroundColor White
Write-Host ""
Write-Host "제거:" -ForegroundColor Yellow
Write-Host "  # flat layout 68개"; $n = 0; Get-ChildItem $GlobalSkillsDir -Directory | ForEach-Object { if ((Test-Path (Join-Path $_.FullName "SKILL.md"))) { Write-Host "  Remove-Item '$($_.FullName)' -Recurse -Force  # $($_.Name)" -ForegroundColor DarkGray; $n++; if ($n -ge 3) { Write-Host "  ... (68개 모두 제거 필요)" -ForegroundColor DarkGray; return } } }; Write-Host "";
Write-Host "  Remove-Item '$pmAgentsDirGlobal' -Recurse -Force" -ForegroundColor White
Write-Host "  Remove-Item '$pmCommandsDirGlobal' -Recurse -Force" -ForegroundColor White
Write-Host "  Remove-Item '$CloneDir' -Recurse -Force  # source 도 제거" -ForegroundColor White
Write-Host ""
Write-Step "log: $Script:LogFile"