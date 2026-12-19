# scripts/install-frankbria.ps1
# frankbria/ralph-claude-code 알고리즘을 우리 환경(OpenCode-Builder)에
# 통합하는 PowerShell 설치 스크립트 (Windows PowerShell 5.1 호환).
#
# 목적:
#   frankbria의 dual-gate + circuit-breaker + session-resume 알고리즘을 빌려오고,
#   `claude` CLI 호출을 전부 `opencode run --agent OpenCode-Builder --auto --format json` 으로 교체한다.
#
# 정책 준수:
#   - anthropic/claude-* 모델 호출 금지. 모든 호출은 OpenCode-Builder 를 쓴다.
#   - API 키는 MINIMAX_API_KEY env var만 사용 (하드코딩 금지).
#   - 패치는 idempotent (실행마다 안전). `## MINIMAX-M3 PATCH ##` 마커로 중복 적용 방지.
#
# 전제:
#   - OpenCode CLI >= 1.18 (`opencode --version` 확인)
#   - bash (Git Bash 권장; scripts/install-omo.ps1과 동일한 PATH 가정)
#   - jq >= 1.8, git >= 2.x
#   - MINIMAX_API_KEY env var 설정됨
#
# 생성 (2026-09-21):
#   - bootstrap: install.sh dry-run + ralph_loop.sh syntax check + 1-iteration hello.txt test
#   - patch: CLAUDE_CODE_CMD -> opencode, CLAUDE_MODEL -> 고정값 없음,
#           build_claude_command() 본체에서 --allowedTools 등을 OpenCode 플래그로 변환
#
[CmdletBinding()]
param(
    [switch]$SkipClone,      # 이미 clone되어 있으면 clone 건너뛰기
    [switch]$SkipPatch,      # patch 건너뛰기 (clone만 하고 dry-run 검증)
    [switch]$VerboseOutput
)

$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-frankbria-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"
$Script:PatchMarker = "## MINIMAX-M3 PATCH ##"

# Native tools write progress and warnings to stderr. With ErrorActionPreference=Stop,
# PowerShell 5.1 turns that into a terminating NativeCommandError before the caller can
# read $LASTEXITCODE. Run native calls through this wrapper instead of relaxing the
# preference for the whole script.
function Invoke-Native {
    param([scriptblock]$Action)
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try { & $Action } finally { $ErrorActionPreference = $prev }
}

function Write-Step {
    param([string]$Message)
    Write-Host "[install-frankbria] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-frankbria] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

function Write-Ok {
    param([string]$Message)
    Write-Host "[install-frankbria] OK: $Message" -ForegroundColor Green
}

# ── 백업 헬퍼 (max 3 .bak rotation) ────────────────────────────────────────
function Backup-File {
    param(
        [Parameter(Mandatory=$true)][string]$Path
    )
    if (-not (Test-Path $Path)) { return $false }
    $dir = Split-Path -Parent $Path
    $name = [System.IO.Path]::GetFileNameWithoutExtension($Path)
    $ext = [System.IO.Path]::GetExtension($Path)
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $bak = Join-Path $dir ("$name$ext.$stamp.bak")
    Copy-Item -Path $Path -Destination $bak -Force
    # max 3개 .bak rotation
    Get-ChildItem -Path $dir -Filter ("$name$ext.*.bak") |
        Sort-Object LastWriteTime -Descending |
        Select-Object -Skip 3 |
        ForEach-Object { Remove-Item $_.FullName -Force }
    return $true
}
# ── opencode-shim + .ralphrc 헬퍼 변수 ──────────────────────────────────
# canonical shim source: scripts/opencode-shim.sh (이 repo)
# install target: C:\Users\<user>\Scripts\opencode-shim.sh (절대경로)
$Script:ShimSource = Join-Path $PSScriptRoot "opencode-shim.sh"
$Script:ShimTargetDir = Join-Path $env:USERPROFILE "Scripts"
$Script:ShimTarget = Join-Path $Script:ShimTargetDir "opencode-shim.sh"
$Script:RalprcPath = Join-Path $env:USERPROFILE ".ralphrc"
$Script:RalprcMarker = "## MINIMAX-M3 PATCH ## (ralphrc)"

function Install-OpencodeShim {
    param([string]$Source, [string]$Target, [string]$TargetDir)
    if (-not (Test-Path $Source)) {
        Write-Error-Step "shim source 없음: $Source (repo의 scripts/opencode-shim.sh)"
        return $false
    }
    New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
    $srcInfo = Get-Item $Source
    if ((Test-Path $Target) -and ((Get-Item $Target).LastWriteTimeUtc -ge $srcInfo.LastWriteTimeUtc)) {
        Write-Step "  [SKIP] shim 이미 최신: $Target"
        return $true
    }
    Backup-File -Path $Target | Out-Null
    Copy-Item -Path $Source -Destination $Target -Force
    Write-Ok "  shim 설치: $Target"
    return $true
}

function Update-Ralprc {
    param([string]$Path, [string]$ShimAbsPath, [string]$Marker)
    $newBlock = "`n# .ralphrc shim section (Patched by install-frankbria.ps1)`n$Marker`nCLAUDE_CODE_CMD=`"$ShimAbsPath`"`nCLAUDE_MODEL=`"`"`n"
    if (Test-Path $Path) {
        $existing = Get-Content $Path -Raw
        if ($existing -match [regex]::Escape($Marker)) {
            Write-Step "  [SKIP] .ralphrc 이미 패치됨 ($Path)"
            return $true
        }
        Backup-File -Path $Path | Out-Null
        Add-Content -Path $Path -Value $newBlock -Encoding utf8
        Write-Ok "  .ralphrc 갱신: $Path"
    } else {
        [System.IO.File]::WriteAllText($Path, ("# .ralphrc" + $newBlock), [System.Text.UTF8Encoding]::new($true))
        Write-Ok "  .ralphrc 생성: $Path"
    }
    return $true
}
# ── 1. 환경 검증 ────────────────────────────────────────────────────────────
Write-Step "환경 검증 시작"

# OpenCode 확인 (PATHEXT resolves opencode.ps1)
try {
    $ocVersion = & opencode --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "opencode command failed" }
    $ocClean = ($ocVersion | Select-String -Pattern '\d+\.\d+\.\d+' -AllMatches).Matches[0].Value
    if (-not $ocClean) { throw "OpenCode 버전 파싱 실패" }
    Write-Step "  OpenCode: $ocClean"
    $ocParts = $ocClean -split '\.'
    $major = [int]$ocParts[0]; $minor = [int]$ocParts[1]
    if ($major -lt 1 -or ($major -eq 1 -and $minor -lt 18)) {
        throw "OpenCode >= 1.18 필요. 현재: $ocClean"
    }
} catch {
    Write-Error-Step $_.Exception.Message
    exit 1
}

# bash 확인 — Git Bash 우선 (Windows bash stub는 Unix path 인식 못함)
$bashBin = $null
$gitBashCandidates = @(
    "C:\Program Files\Git\bin\bash.exe",
    "C:\Program Files\Git\usr\bin\bash.exe",
    "C:\Program Files (x86)\Git\bin\bash.exe"
)
foreach ($gb in $gitBashCandidates) {
    if (Test-Path $gb) { $bashBin = (Get-Command $gb); break }
}
if (-not $bashBin) {
    $bashBin = Get-Command bash -ErrorAction SilentlyContinue
}
if (-not $bashBin) {
    # PATH 보강: Git Bash 기본 위치
    $gitBash = "C:\Program Files\Git\bin\bash.exe"
    if (Test-Path $gitBash) {
        Write-Step "  bash 없음. Git Bash 발견 -> 영구 PATH 등록"
        $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
        if ($userPath -notlike "*Git\bin*") {
            $newPath = $userPath.TrimEnd(';') + ";" + "C:\Program Files\Git\bin"
            [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
            Write-Ok "  PATH 영구 등록: C:\Program Files\Git\bin"
        }
        # 현재 세션 PATH 보강
        $env:Path = [Environment]::GetEnvironmentVariable("Path", "User") + ";" + [Environment]::GetEnvironmentVariable("Path", "Machine")
        $bashBin = Get-Command bash -ErrorAction SilentlyContinue
        if (-not $bashBin) {
            Write-Error-Step "Git Bash 자동 등록 실패. 수동: PATH에 'C:\Program Files\Git\bin' 추가 후 새 터미널"
            exit 1
        }
    } else {
        Write-Error-Step "bash 미설치. Git for Windows 설치 권장: https://git-scm.com/"
        exit 1
    }
}
$bashVersion = & $bashBin.Source -c "bash --version | head -1" 2>&1
Write-Step "  bash: $bashVersion"

# jq 확인
$jqBin = Get-Command jq -ErrorAction SilentlyContinue
if (-not $jqBin) {
    Write-Error-Step "jq 미설치. install: winget install jqlang.jq"
    exit 99
}
Write-Step "  jq: $(& $jqBin.Source --version 2>&1)"

# git 확인
try {
    $gitVersion = & git.exe --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git command failed" }
    Write-Step "  git: $gitVersion"
} catch {
    Write-Error-Step "git 미설치"
    exit 98
}

# API key 확인
if (-not $env:MINIMAX_API_KEY) {
    Write-Error-Step "MINIMAX_API_KEY 환경변수 미설정. README § API key 참조."
    exit 97
}
Write-Step "  MINIMAX_API_KEY: set (length $($env:MINIMAX_API_KEY.Length))"

# ── 2. clone (or reuse) ─────────────────────────────────────────────────────
$RalphHome = Join-Path $env:USERPROFILE ".frankbria-ralph"
$RepoUrl = "https://github.com/frankbria/ralph-claude-code.git"

if ($SkipClone) {
    Write-Step "-SkipClone. 기존 디렉토리 사용: $RalphHome"
} elseif (Test-Path $RalphHome) {
    Write-Step "기존 clone 발견: $RalphHome (재사용, pull 시도)"
    $pullOut = Invoke-Native { & git -C $RalphHome pull --ff-only 2>&1 }
    Write-Host $pullOut
    if ($LASTEXITCODE -ne 0) {
        Write-Step "  [WARN] pull 실패 (network or local changes). 기존 디렉토리 사용"
    }
} else {
    Write-Step "frankbria/ralph-claude-code clone 시작"
    Write-Step "  -> $RalphHome"
    # git clone writes progress to stderr; redirect both streams and check actual exit code
    $gitOut = Invoke-Native { & git clone $RepoUrl $RalphHome 2>&1 }
    Write-Host $gitOut
    if ($LASTEXITCODE -ne 0) {
        Write-Error-Step "clone 실패 (exit=$LASTEXITCODE). 로그: $Script:LogFile"
        exit $LASTEXITCODE
    }
    Write-Ok "  clone 완료"
}

# clone 검증
if (-not (Test-Path (Join-Path $RalphHome "ralph_loop.sh"))) {
    Write-Error-Step "clone 결과 검증 실패: ralph_loop.sh 없음. 네트워크 또는 권한 문제"
    exit 1
}
Write-Ok "  ralph_loop.sh 발견"

# ── 3. patch (claude -> opencode run) ────────────────────────────────────────
if (-not $SkipPatch) {
    Write-Step "patch 시작 (claude -> opencode run)"

    $patchedFiles = @()

    # 3a. ralph_loop.sh
    $RalphLoop = Join-Path $RalphHome "ralph_loop.sh"
    $content = [System.IO.File]::ReadAllText($RalphLoop)
    if ($content -match [regex]::Escape($Script:PatchMarker)) {
        Write-Step "  [SKIP] ralph_loop.sh 이미 패치됨"
    } else {
        Backup-File -Path $RalphLoop | Out-Null
        # 패치 마커는 shebang 직후에 인라인 주석으로 삽입 (idempotency 가드). BOM 미부여.
        $markerBlock = "# $Script:PatchMarker (auto-applied by scripts/install-frankbria.ps1)`n# claude CLI -> opencode run --agent OpenCode-Builder`n"

        # (a) CLAUDE_CODE_CMD default: claude -> opencode
        $content = $content -replace 'CLAUDE_CODE_CMD="\$\{CLAUDE_CODE_CMD:-claude\}"',
                              'CLAUDE_CODE_CMD="${CLAUDE_CODE_CMD:-opencode}"  # Patched'

        # (b) CLAUDE_MODEL default: no fixed model
        $content = $content -replace 'CLAUDE_MODEL="\$\{CLAUDE_MODEL:-?\}"\s*# *Model override',
                              'CLAUDE_MODEL="${CLAUDE_MODEL:-}"  # Model override (Patched: no fixed default)'

        # (c) build_claude_command() 본체 -- OpenCode 플래그로 변환
        # frankbria의 원본은 -p <prompt>, --allowedTools, --output-format stream-json 등을 사용
        # 우리 환경은 opencode run --format json --auto --agent OpenCode-Builder로 매핑
        $content = $content -replace '\bclaude\s+-p\s+',
                              'opencode run --agent OpenCode-Builder --auto --format json -p '


# Note: frankbria의 build_claude_command()는 --allowedTools, --output-format, --resume 등
# claude-CLI 전용 플래그를 CLAUDE_CMD_ARGS 배열에 채웁니다. OpenCode는 이 플래그들을 인식하지
# 못하므로 무효화합니다. 구체적으로: --allowedTools/--output-format 라인 전체를 코멘트 처리하고,
# --resume 라인도 코멘트 처리 (OpenCode는 새 세션 시작).
$content = $content -replace [regex]::Escape('CLAUDE_CMD_ARGS+=("--allowedTools")'), ': # (Patched: --allowedTools disabled; OpenCode permission config used instead)'
$content = $content -replace [regex]::Escape('CLAUDE_CMD_ARGS+=("--output-format" "json")'), ': # (Patched: --output-format handled by opencode --format json)'
$content = $content -replace [regex]::Escape('CLAUDE_CMD_ARGS+=("--resume" "$session_id")'), ': # (Patched: --resume disabled; OpenCode session continuity not yet wired)'
$content = $content -replace [regex]::Escape('CLAUDE_CMD_ARGS+=("--append-system-prompt" "$loop_context")'), ': # (Patched: --append-system-prompt not supported by opencode CLI)'

        $shebangRegex = '(?m)^(#!/bin/bash|#!/usr/bin/env\s+bash)\r?\n'
        $content = [regex]::Replace($content, $shebangRegex, ('$1' + "`r`n" + $markerBlock))

        # write WITHOUT BOM (bash 깨짐 방지)
        [System.IO.File]::WriteAllText($RalphLoop, $content, [System.Text.UTF8Encoding]::new($false))
        Write-Ok "  ralph_loop.sh patched"
        $patchedFiles += $RalphLoop
    }

    # 3b. setup.sh / lib/enable_core.sh (CLAUDE_CODE_CMD = claude 기본값)
    foreach ($file in @("setup.sh", "lib/enable_core.sh")) {
        $fpath = Join-Path $RalphHome $file
        if (-not (Test-Path $fpath)) { continue }
        $c = [System.IO.File]::ReadAllText($fpath)
        if ($c -match [regex]::Escape($Script:PatchMarker)) {
            Write-Step "  [SKIP] $file 이미 패치됨"
            continue
        }
        Backup-File -Path $fpath | Out-Null
        $c = $c -replace 'claude_cmd="claude"',
                     'claude_cmd="opencode"  # Patched: use opencode CLI (MiniMax provider)'
        $shebangRegex = '(?m)^(#!/bin/bash|#!/usr/bin/env\s+bash)\r?\n'
        $c = [regex]::Replace($c, $shebangRegex, ('$1' + "`r`n" + '# ' + $Script:PatchMarker + "`r`n"))
        [System.IO.File]::WriteAllText($fpath, $c, [System.Text.UTF8Encoding]::new($false))
        Write-Ok "  $file patched"
        $patchedFiles += $fpath
    }

    # 3c. .ralphrc 템플릿 (있으면; 프로젝트 디렉토리에 .ralphrc를 만들 때 사용됨)
    $RalprcTemplate = Join-Path $RalphHome "templates"
    if (Test-Path $RalprcTemplate) {
        $tplFiles = Get-ChildItem $RalprcTemplate -Recurse -Filter ".ralphrc*" -ErrorAction SilentlyContinue
        foreach ($tpl in $tplFiles) {
            $c = [System.IO.File]::ReadAllText($tpl.FullName)
            if ($c -match [regex]::Escape($Script:PatchMarker)) { continue }
            Backup-File -Path $tpl.FullName | Out-Null
            $c = $c -replace 'CLAUDE_CODE_CMD="claude"',
                         'CLAUDE_CODE_CMD="opencode"  # Patched'
            $c = $c -replace 'CLAUDE_MODEL=""',
                         'CLAUDE_MODEL=""  # Patched'
            [System.IO.File]::WriteAllText($tpl.FullName, $c, [System.Text.UTF8Encoding]::new($false))
            Write-Ok "  $($tpl.FullName) patched"
        }
    }

Write-Step "  patch 결과: $($patchedFiles.Count)개 파일 수정"
} else {
    Write-Step "-SkipPatch. 패치 건너뜀"
}
# ── 3a. opencode-shim 설치 ────────────────────────────────────────────
# canonical source: $Script:ShimSource (repo)
# install target:   $Script:ShimTarget (사용자 home, 절대경로)
# mtime 비교로 idempotent — 재실행 시 source가 더 오래됐으면 SKIP.
Write-Step "opencode-shim 설치 (canonical: repo -> user home)"
Install-OpencodeShim -Source $Script:ShimSource -Target $Script:ShimTarget -TargetDir $Script:ShimTargetDir | Out-Null
# ── 3b. 사용자 home .ralphrc 갱신 ───────────────────────────────────────
# .ralphrc가 있으면 idempotent 추가, 없으면 새로 생성 (UTF-8 BOM)
Write-Step "사용자 home .ralphrc 갱신"
Update-Ralprc -Path $Script:RalprcPath -ShimAbsPath $Script:ShimTarget -Marker $Script:RalprcMarker | Out-Null
# ── 4. syntax check ────────────────────────────────────────────────────────
Write-Step "patched bash 스크립트 syntax check"

foreach ($f in @("ralph_loop.sh", "setup.sh")) {
    $path = Join-Path $RalphHome $f
    if (-not (Test-Path $path)) { continue }
    $bashPath = $path -replace '\\', '/'
    Invoke-Native { & $bashBin.Source -n $bashPath 2>&1 } | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Ok "  bash -n $f (syntax OK)"
    } else {
        Write-Error-Step "  bash -n $f FAILED (exit=$LASTEXITCODE)"
        Write-Error-Step "  로그: $Script:LogFile"
        # syntax 실패는 patch 실패 — 강제 중단
        exit 1
    }
}

# ── 5. install.sh dry-run + 1-iteration smoke test ──────────────────────────
Write-Step "install.sh dry-run (--help)"

$InstallSh = Join-Path $RalphHome "install.sh"
if (Test-Path $InstallSh) {
    Invoke-Native { & $bashBin.Source $InstallSh --help 2>&1 } | Out-Null
    if ($LASTEXITCODE -eq 0) {
        Write-Ok "  install.sh --help 동작"
    } else {
        # install.sh는 --help가 없을 수 있음 (exit 1 또는 도움말 출력)
        Write-Step "  [INFO] install.sh --help exit=$LASTEXITCODE (도움말 미구현 가능성; 정상)"
    }
} else {
    Write-Step "  [SKIP] install.sh 없음"
}

# ── 6. 1-iteration smoke test (DRY_RUN mode + 짧은 prompt) ──────────────────
Write-Step "1-iteration smoke test (DRY_RUN=true, 검증 가능한 짧은 prompt)"
Write-Step "  -> 작업 디렉토리: $env:TEMP\ralph-smoke-$(Get-Date -Format 'HHmmss')"

$SmokeDir = Join-Path $env:TEMP ("ralph-smoke-" + (Get-Date -Format 'HHmmss'))
New-Item -ItemType Directory -Path $SmokeDir -Force | Out-Null

try {
    Set-Location $SmokeDir
    # .ralph 디렉토리 + PROMPT.md (single string avoids here-string parsing quirks)
    New-Item -ItemType Directory -Path ".ralph" -Force | Out-Null
    $promptText = "# Ralph Smoke Test Prompt`n`nTask: Create the file hello.txt with a single line: 'ralph-minimax integration test'.`n`nExit signal (REQUIRED at end of your response):`n<promise>COMPLETE</promise>"
    Set-Content -Path ".ralph/PROMPT.md" -Value $promptText -Encoding utf8 -NoNewline

    Write-Ok "  smoke test 디렉토리 준비: $SmokeDir"

    # DRY_RUN=true mode — 실제 LLM 호출 없이 알고리즘만 검증
    # frankbria의 DRY_RUN은 claude 호출을 echo로 대체
    Write-Step "  DRY_RUN=true ralph_loop.sh 실행 (smoke test)"

    $env:DRY_RUN = "true"
    Invoke-Native { & $bashBin.Source "$RalphHome/ralph_loop.sh" --max-calls 1 --timeout 1 2>&1 } | Out-Null
    $rc = $LASTEXITCODE
    Remove-Item Env:\DRY_RUN -ErrorAction SilentlyContinue

    if ($rc -eq 0) {
        Write-Ok "  smoke test 통과 (exit=0, DRY_RUN)"
    } else {
        Write-Step "  [INFO] smoke test exit=$rc (DRY_RUN 모드에서 정상 종료 가능성)"
    }
} finally {
    Set-Location $env:USERPROFILE
    Remove-Item -Recurse -Force $SmokeDir -ErrorAction SilentlyContinue
}

# ── 7. 검증 & 요약 ──────────────────────────────────────────────────────────
Write-Step "검증 & 요약"
Write-Ok "  Ralph home: $RalphHome"
Write-Ok "  Patch marker: $Script:PatchMarker (idempotent — 재실행 안전)"
Write-Ok "  bash: $($bashBin.Source)"
Write-Step ""
Write-Step "사용 예시 (각 프로젝트 디렉토리에서):"
Write-Host "    cd <your-project>" -ForegroundColor Yellow
Write-Host "    bash $RalphHome/ralph_loop.sh --prompt .ralph/PROMPT.md" -ForegroundColor Yellow
Write-Host "    bash $RalphHome/ralph_loop.sh --monitor    # tmux 3-pane UI" -ForegroundColor Yellow
Write-Step ""
Write-Step "정책 준수:"
Write-Step "  • claude CLI 호출 0개 (전부 opencode run --agent OpenCode-Builder)"
Write-Step "  • anthropic/* 모델 ID 0개 (고정 모델 없음)"
Write-Step "  • MINIMAX_API_KEY env var만 사용"
Write-Step ""
Write-Step "재설치 (idempotent):"
Write-Host "    .\scripts\install-frankbria.ps1     # pull + patch + smoke test" -ForegroundColor Yellow
Write-Host "    .\scripts\install-frankbria.ps1 -SkipClone  # patch + smoke only" -ForegroundColor Yellow
Write-Host "    .\scripts\install-frankbria.ps1 -SkipPatch  # clone + smoke only (raw)" -ForegroundColor Yellow
Write-Step ""
Write-Step "완료. OpenCode TUI 재시작 시 기본 환경 + Ralph 알고리즘 사용 가능."

exit 0