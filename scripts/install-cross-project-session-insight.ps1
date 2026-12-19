# scripts/install-cross-project-session-insight.ps1
# ============================================================
# cross-project-session-insight 스킬 전역 설치 스크립트
# (Windows PowerShell 5.1 호환, UTF-8 BOM)
#
# 용도: 프로젝트 `.opencode/skills/cross-project-session-insight/`를
#       user-level `~/.config/opencode/skills/`로 동기화. 이로써
#       어떤 cwd에서 `opencode run --auto '모든 세션 한눈에'`를
#       호출해도 자동 발동됨.
#
# - Python 3 필요 (skill의 build script)
# - OpenCode >= 1.18 필요
# - DB 경로: $env:OPENCODE_DB_PATH (override) 또는 ~/.local/share/opencode/opencode.db (default)
# - skill은 user-level로만 등록; opencode의 project-scoped .opencode/skills/도 자동 merge.
#
# 멱등: 여러 번 실행해도 OK. source mtime이 target보다 오래됐으면 SKIP.
# 재실행: .\scripts\install-cross-project-session-insight.ps1
# 상세 로그: -VerboseOutput
#
# 2026-10-03 첫 작성. cross-project-session-insight skill (commit fb055a2).

[CmdletBinding()]
param(
    [switch]$VerboseOutput
)

# PowerShell 5.1 호환: UTF-8 출력 + 한글 깨짐 방지
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-cpsi-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

function Write-Step {
    param([string]$Message)
    Write-Host "[install-cpsi] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-cpsi] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# ============================================================
# Step 0. Resolve source + destination paths
# ============================================================
Write-Step "경로 결정 중"

$ScriptDir = $PSScriptRoot
$RepoRoot = Split-Path -Parent $ScriptDir
$SourceDir = Join-Path $RepoRoot ".opencode\skills\cross-project-session-insight"
$GlobalSkillsDir = Join-Path $env:USERPROFILE ".config\opencode\skills"
$TargetDir = Join-Path $GlobalSkillsDir "cross-project-session-insight"

if (-not (Test-Path -LiteralPath $SourceDir)) {
    Write-Error-Step "소스 skill 폴더를 찾을 수 없습니다: $SourceDir"
    Write-Error-Step "  이 스크립트는 opencode-config repo의 scripts/ 안에서 실행되어야 합니다."
    exit 1
}
Write-Step "  Source : $SourceDir"
Write-Step "  Target : $TargetDir"

# ============================================================
# Step 1. Prereq check
# ============================================================
Write-Step "선행 조건 검증"

# Python
try {
    $pyVersionOutput = & python --version 2>&1
    if ($LASTEXITCODE -ne 0) {
        throw "python command failed"
    }
    Write-Step "  Python: $pyVersionOutput"
} catch {
    Write-Error-Step "Python 3 not found in PATH. install from https://python.org or via 'winget install Python.Python.3.12'."
    exit 1
}

# OpenCode
try {
    $ocVersion = & opencode --version 2>&1 | Select-Object -First 1
    if ($LASTEXITCODE -ne 0) {
        throw "opencode command failed"
    }
    Write-Step "  OpenCode: $ocVersion"
} catch {
    Write-Error-Step "opencode CLI not found. install with 'npm install -g opencode-ai'."
    exit 1
}

# ============================================================
# Step 2. Copy skill to user-level
# ============================================================
Write-Step "User-level skill 동기화"

# Ensure target parent exists
if (-not (Test-Path -LiteralPath $GlobalSkillsDir)) {
    New-Item -ItemType Directory -Path $GlobalSkillsDir -Force | Out-Null
    Write-Step "  생성: $GlobalSkillsDir"
}

# Idempotency: if target exists and source mtime <= target mtime, SKIP
$shouldCopy = $true
if (Test-Path -LiteralPath $TargetDir) {
    $sourceMtime = (Get-Item -LiteralPath $SourceDir).LastWriteTime
    $targetMtime = (Get-Item -LiteralPath $TargetDir).LastWriteTime
    if ($sourceMtime -le $targetMtime) {
        Write-Step "  이미 최신 버전 (source mtime <= target mtime). SKIP."
        $shouldCopy = $false
    } else {
        Write-Step "  새 버전 발견 (source mtime > target mtime). 재설치 진행."
    }
}

if ($shouldCopy) {
    # Backup rotation: keep up to 3 .bak copies
    if (Test-Path -LiteralPath $TargetDir) {
        $bakName = "{0}.bak.{1:yyyyMMdd-HHmmss}" -f $TargetDir, (Get-Date)
        Move-Item -LiteralPath $TargetDir -Destination $bakName
        Write-Step "  백업 생성: $bakName"
        # Keep only 3 most-recent .bak
        $baks = Get-ChildItem -LiteralPath $GlobalSkillsDir -Filter "cross-project-session-insight.bak.*" -Directory |
            Sort-Object LastWriteTime -Descending
        if ($baks.Count -gt 3) {
            $baks | Select-Object -Skip 3 | ForEach-Object {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force
                Write-Step "  오래된 백업 삭제: $($_.Name)"
            }
        }
    }
    # Copy
    Copy-Item -LiteralPath $SourceDir -Destination $TargetDir -Recurse -Force
    Write-Step "  복사 완료: $TargetDir"
}

# Verify both files exist
$skillMd = Join-Path $TargetDir "SKILL.md"
$buildScript = Join-Path $TargetDir "scripts\build_insight.py"
if (-not (Test-Path -LiteralPath $skillMd)) {
    Write-Error-Step "SKILL.md not found at $skillMd after copy"
    exit 1
}
if (-not (Test-Path -LiteralPath $buildScript)) {
    Write-Error-Step "build_insight.py not found at $buildScript after copy"
    exit 1
}
Write-Step "  검증: SKILL.md + scripts/build_insight.py 모두 존재"

# ============================================================
# Step 3. Run skill once to verify it works in this user-level location
# ============================================================
Write-Step "Skill 동작 검증 (build script syntax check + argparse)"
try {
    # build_insight.py는 Phase 3 빌드 스크립트라서 --prompts/--out 필수.
    # dry-build 자체로는 의미 있는 검증이 어려우므로, --help 으로 syntax
    # 검증 (Python 이 script 파싱 가능 + argparse 동작 확인).
    # PowerShell 5.1 native command invocation treats ANY stderr line as
    # RemoteException/NativeCommandError even when exit=0, and `2>$null` does NOT
    # suppress stderr for native exes (only for cmdlets). Use Start-Process -Wait
    # with -RedirectStandardError/-RedirectStandardOutput to temp files -- this
    # fully decouples Python's stderr from our PowerShell error stream.
    $stdoutFile = Join-Path $env:TEMP "cpsi-stdout-$(Get-Random).txt"
    $stderrFile = Join-Path $env:TEMP "cpsi-stderr-$(Get-Random).txt"
    $proc = Start-Process -FilePath "python" -ArgumentList "`"$buildScript`" --help" `
        -NoNewWindow -Wait -PassThru `
        -RedirectStandardOutput $stdoutFile `
        -RedirectStandardError $stderrFile
    $helpText = if (Test-Path -LiteralPath $stdoutFile) { (Get-Content -LiteralPath $stdoutFile -Raw) } else { "" }
    Remove-Item -LiteralPath $stdoutFile, $stderrFile -Force -ErrorAction SilentlyContinue
    if ($proc.ExitCode -ne 0) {
        Write-Error-Step "build script syntax check failed with exit $($proc.ExitCode)"
        exit 1
    }
    if (-not ($helpText -match 'usage:' -and $helpText -match '--prompts')) {
        Write-Error-Step "build script --help 출력에 필요한 인자가 안 보입니다 (script 손상 가능성)"
        exit 1
    }
    Write-Step "  검증 통과: build_insight.py syntax OK, --prompts/--out 인식"
} catch {
    Write-Error-Step "build script 실행 실패: $_"
    exit 1
}

# ============================================================
# Step 4. Done
# ============================================================
Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "cross-project-session-insight skill 설치 완료" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
Write-Host ""
Write-Host "위치: $TargetDir" -ForegroundColor Yellow
Write-Host ""
Write-Host "사용법 (어디서든):" -ForegroundColor Yellow
Write-Host "  opencode run --auto '모든 세션 한눈에'" -ForegroundColor White
Write-Host "  opencode run --auto '내 모든 opencode 세션 보여줘'" -ForegroundColor White
Write-Host "  opencode run --auto 'cross-project session view'" -ForegroundColor White
Write-Host ""
Write-Host "DB 경로 override: " -NoNewline
Write-Host "`$env:OPENCODE_DB_PATH = '<custom path>'" -ForegroundColor White
Write-Host "출력 경로 override: " -NoNewline
Write-Host "`$env:CROSS_PROJECT_INSIGHT_OUTPUT_PATH = '<custom html path>'" -ForegroundColor White
Write-Host ""
Write-Host "HTML 위치: $TargetDir\.out\session-insight.html" -ForegroundColor Yellow
Write-Host "브라우저에서 열어서 확인하세요." -ForegroundColor Green
Write-Host ""
Write-Step "log: $Script:LogFile"
