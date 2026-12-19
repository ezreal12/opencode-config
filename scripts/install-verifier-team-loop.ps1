# scripts/install-verifier-team-loop.ps1
# ============================================================
# verifier-team-loop baseline pin + ownership guard
# (Windows PowerShell 5.1 호환, UTF-8 BOM + LF)
#
# 소유권 (단일 source of truth = 이 repo):
#   Verifier-Team-Lead.md        repo-owned  (.opencode/agents/)
#   Verifier-Team-Member.md      repo-owned  (.opencode/agents/)
#   verifier-team-loop/SKILL.md  repo-owned  (.opencode/skills/)
#   verifier-loop-controller.js  repo-owned  (이 installer 대상 아님)
#
# upstream ezreal12/verifier-team-loop 는 read-only baseline 이다.
# upstream 의 프롬프트/스킬은 v3 포크 이전 판이므로 덮어쓰기 권위가 없다.
# 정식 배포 경로는 scripts/sync-global-config.ps1 이다.
#
# 따라서 이 installer 는:
#   1) 고정 ref 를 checkout 하고 HEAD 가 그 ref 와 같은지 검증한다.
#   2) 소유권/해시/manifest 를 근거로 덮어쓰기를 거부한다.
#      - repo-owned 대상은 기본적으로 배포하지 않는다 (-IncludeRepoOwned 로만 포함).
#        -IncludeRepoOwned 의 배포 소스는 upstream clone 이 아니라 이 repo 다.
#      - 이 installer 가 마지막으로 쓴 파일(manifest 해시 일치)만 무프롬프트 교체한다.
#      - 그 밖의 파일(외부 배포/로컬 편집/더 최신)은 -Force 없이는 건드리지 않는다.
#   3) baseline 증거를 ~/.verifier-team-loop/.version + install manifest 에 남긴다.
#
# 사용:
#   .\scripts\install-verifier-team-loop.ps1                       # pin 검증 + baseline (배포 0)
#   .\scripts\install-verifier-team-loop.ps1 -DryRun               # 선행 조건 + ref 정책만
#   .\scripts\install-verifier-team-loop.ps1 -Ref <sha>            # 다른 커밋으로 baseline 이동
#   .\scripts\install-verifier-team-loop.ps1 -AllowFloatingRef -Ref main
#   .\scripts\install-verifier-team-loop.ps1 -IncludeRepoOwned -Force
#   .\scripts\install-verifier-team-loop.ps1 -SelfTest             # 오프라인 로직 테스트
#
# 종료 코드: 0 성공, 1 선행/검증 실패, 2 ref 정책 위반, 3 덮어쓰기 차단
#
# 이력: 2026-11-18 첫 작성 (초기 ref bcd6776). 2026-11-19 소유권/핀/덮어쓰기 가드 추가.
# ============================================================

[CmdletBinding()]
param(
    [Alias("Version")]
    [string]$Ref = "8519da4c7513659478375024c5d22c99c5c15b59",
    [string]$RepoUrl = "https://github.com/ezreal12/verifier-team-loop.git",
    [switch]$DryRun,
    [switch]$VerboseOutput,
    [switch]$AllowFloatingRef,
    [switch]$IncludeRepoOwned,
    [switch]$Force,
    [switch]$SelfTest
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-verifier-team-loop-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

function Write-Step {
    param([string]$Message, [string]$Color = "Cyan")
    Write-Host "[install-vtl] $Message" -ForegroundColor $Color
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Warn-Step {
    param([string]$Message)
    Write-Host "[install-vtl] WARN: $Message" -ForegroundColor Yellow
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] WARN: $Message"
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-vtl] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# ============================================================
# Pure policy helpers (no side effects; unit-testable via -SelfTest)
# ============================================================

function Test-FullSha {
    param([string]$Value)
    return ($Value -match '^[0-9a-fA-F]{40}$')
}

function Get-RefKind {
    param([string]$Value)
    if (Test-FullSha $Value) { return 'sha' }
    if ($Value -match '^[0-9a-fA-F]{7,39}$') { return 'short-sha' }
    if ($Value -match '^v?[0-9]+\.[0-9]+\.[0-9]+([\-+][0-9A-Za-z\.\-]+)?$') { return 'tag' }
    return 'name'
}

function Get-RefPolicy {
    param([string]$Value, [string[]]$RemoteRefs)
    $kind = Get-RefKind $Value
    $isBranch = $false
    $isTag = $false
    if ($RemoteRefs) {
        if ($RemoteRefs -contains "refs/heads/$Value") { $isBranch = $true }
        if (($RemoteRefs -contains "refs/tags/$Value") -or ($RemoteRefs -contains "refs/tags/$Value^{}")) { $isTag = $true }
    }
    if ($isBranch) {
        return @{ Kind = 'branch'; Pinned = $false; RequiresFloating = $true; Blocked = $false; Reason = 'branch refs can move; pass -AllowFloatingRef to accept a non-reproducible checkout' }
    }
    if ($kind -eq 'sha') {
        return @{ Kind = 'sha'; Pinned = $true; RequiresFloating = $false; Blocked = $false; Reason = 'full 40-hex commit id; HEAD is verified against it' }
    }
    if ($kind -eq 'short-sha') {
        return @{ Kind = 'short-sha'; Pinned = $false; RequiresFloating = $false; Blocked = $true; Reason = 'short SHA is ambiguous; use the full 40-hex commit id' }
    }
    if (($kind -eq 'tag') -or $isTag) {
        return @{ Kind = 'tag'; Pinned = $false; RequiresFloating = $false; Blocked = $false; Reason = 'tag resolves to a commit and is recorded; tags can be moved upstream' }
    }
    return @{ Kind = 'name'; Pinned = $false; RequiresFloating = $false; Blocked = $true; Reason = 'ref is not a 40-hex SHA, semver tag, or known remote ref' }
}

function Get-OverwriteDecision {
    param(
        [bool]$DestExists,
        [string]$SrcHash,
        [string]$DestHash,
        [string]$ManagedHash,
        [bool]$DestNewer,
        [bool]$Force
    )
    if (-not $DestExists) { return @{ Code = 'CREATE'; NeedsForce = $false } }
    if ($SrcHash -and $DestHash -and ($SrcHash -eq $DestHash)) { return @{ Code = 'SKIP_IDENTICAL'; NeedsForce = $false } }
    if ($ManagedHash -and $DestHash -and ($ManagedHash -eq $DestHash)) { return @{ Code = 'UPDATE_MANAGED'; NeedsForce = $false } }
    $blockedCode = if ($DestNewer) { 'BLOCKED_NEWER' } else { 'BLOCKED_FOREIGN' }
    if ($Force) { return @{ Code = 'ALLOW_FORCED'; NeedsForce = $false; WasBlocked = $blockedCode } }
    return @{ Code = $blockedCode; NeedsForce = $true; WasBlocked = $blockedCode }
}

function Get-DeployScope {
    param([string]$Owner, [bool]$IncludeRepoOwned)
    if (($Owner -eq 'repo') -and (-not $IncludeRepoOwned)) {
        return @{ Deploy = $false; Reason = 'repo-owned; canonical deployer is scripts/sync-global-config.ps1' }
    }
    return @{ Deploy = $true; Reason = '' }
}

# Repo-owned targets deploy the repo copy. The upstream clone is baseline only.
function Get-SourceRoot {
    param([string]$Owner, [string]$RepoRoot, [string]$CloneDir)
    if ($Owner -eq 'repo') { return $RepoRoot }
    return $CloneDir
}

# 3개 배포 후보. Owner 는 이 repo 기준으로 고정한다 (upstream 은 baseline 일 뿐).
$TargetSpecs = @(
    @{ Name = 'Verifier-Team-Lead.md';   Owner = 'repo'; Src = '.opencode\agents\Verifier-Team-Lead.md' },
    @{ Name = 'Verifier-Team-Member.md'; Owner = 'repo'; Src = '.opencode\agents\Verifier-Team-Member.md' },
    @{ Name = 'SKILL.md';                Owner = 'repo'; Src = '.opencode\skills\verifier-team-loop\SKILL.md' }
)

$RepoRoot = Split-Path -Parent $PSScriptRoot
$PinnedRef = '8519da4c7513659478375024c5d22c99c5c15b59'

function Invoke-SelfTest {
    $script:selfTotal = 0
    $script:selfFail = 0

    function Test-Case {
        param([string]$Name, [bool]$Ok, [string]$Detail = '')
        $script:selfTotal++
        if ($Ok) {
            Write-Host "  PASS $Name" -ForegroundColor Green
        } else {
            $script:selfFail++
            Write-Host "  FAIL $Name $Detail" -ForegroundColor Red
        }
    }

    Write-Host "[install-vtl] SELF-TEST (offline)" -ForegroundColor Cyan

    # --- ref policy ---
    $p = Get-RefPolicy -Value $PinnedRef -RemoteRefs @()
    Test-Case 'ref: 40-hex is pinned' (($p.Kind -eq 'sha') -and $p.Pinned -and (-not $p.Blocked)) "got=$($p.Kind)"

    $p = Get-RefPolicy -Value 'main' -RemoteRefs @('refs/heads/main','refs/tags/v1.0.0')
    Test-Case 'ref: branch requires -AllowFloatingRef' (($p.Kind -eq 'branch') -and $p.RequiresFloating -and (-not $p.Blocked)) "got=$($p.Kind)"

    $p = Get-RefPolicy -Value 'v1.0.0' -RemoteRefs @('refs/heads/main','refs/tags/v1.0.0')
    Test-Case 'ref: tag is accepted but not pinned' (($p.Kind -eq 'tag') -and (-not $p.Pinned) -and (-not $p.Blocked)) "got=$($p.Kind)"

    $p = Get-RefPolicy -Value '8519da4' -RemoteRefs @()
    Test-Case 'ref: short SHA is blocked' (($p.Kind -eq 'short-sha') -and $p.Blocked) "got=$($p.Kind)"

    $p = Get-RefPolicy -Value 'release-branch' -RemoteRefs @('refs/heads/main')
    Test-Case 'ref: unknown name is blocked' (($p.Kind -eq 'name') -and $p.Blocked) "got=$($p.Kind)"

    Test-Case 'ref: default is a full SHA' (Test-FullSha $Ref) "Ref=$Ref"
    Test-Case 'ref: documented pin matches default' ($PinnedRef -eq $Ref) "PinnedRef=$PinnedRef Ref=$Ref"

    # --- overwrite gate ---
    $d = Get-OverwriteDecision -DestExists $false -SrcHash 'A' -DestHash '' -ManagedHash '' -DestNewer $false -Force $false
    Test-Case 'overwrite: missing destination -> CREATE' ($d.Code -eq 'CREATE') "got=$($d.Code)"

    $d = Get-OverwriteDecision -DestExists $true -SrcHash 'A' -DestHash 'A' -ManagedHash '' -DestNewer $false -Force $false
    Test-Case 'overwrite: identical -> SKIP' ($d.Code -eq 'SKIP_IDENTICAL') "got=$($d.Code)"

    $d = Get-OverwriteDecision -DestExists $true -SrcHash 'B' -DestHash 'A' -ManagedHash 'A' -DestNewer $false -Force $false
    Test-Case 'overwrite: manifest match -> UPDATE' ($d.Code -eq 'UPDATE_MANAGED') "got=$($d.Code)"

    $d = Get-OverwriteDecision -DestExists $true -SrcHash 'B' -DestHash 'A' -ManagedHash 'Z' -DestNewer $false -Force $false
    Test-Case 'overwrite: foreign file -> BLOCKED_FOREIGN' (($d.Code -eq 'BLOCKED_FOREIGN') -and $d.NeedsForce) "got=$($d.Code)"

    $d = Get-OverwriteDecision -DestExists $true -SrcHash 'B' -DestHash 'A' -ManagedHash 'Z' -DestNewer $true -Force $false
    Test-Case 'overwrite: newer file -> BLOCKED_NEWER' (($d.Code -eq 'BLOCKED_NEWER') -and $d.NeedsForce) "got=$($d.Code)"

    $d = Get-OverwriteDecision -DestExists $true -SrcHash 'B' -DestHash 'A' -ManagedHash 'Z' -DestNewer $true -Force $true
    Test-Case 'overwrite: -Force allows but records prior block' (($d.Code -eq 'ALLOW_FORCED') -and ($d.WasBlocked -eq 'BLOCKED_NEWER')) "got=$($d.Code)"

    # --- ownership scope ---
    $s = Get-DeployScope -Owner 'repo' -IncludeRepoOwned $false
    Test-Case 'ownership: repo-owned skipped by default' (-not $s.Deploy) "Deploy=$($s.Deploy)"

    $s = Get-DeployScope -Owner 'repo' -IncludeRepoOwned $true
    Test-Case 'ownership: -IncludeRepoOwned includes repo files' ($s.Deploy) "Deploy=$($s.Deploy)"

    $s = Get-DeployScope -Owner 'upstream' -IncludeRepoOwned $false
    Test-Case 'ownership: upstream-owned deploys by default' ($s.Deploy) "Deploy=$($s.Deploy)"

    $srcRoot = Get-SourceRoot -Owner 'repo' -RepoRoot 'R' -CloneDir 'C'
    Test-Case 'ownership: repo source root is the repo' ($srcRoot -eq 'R') "got=$srcRoot"
    $srcRoot = Get-SourceRoot -Owner 'upstream' -RepoRoot 'R' -CloneDir 'C'
    Test-Case 'ownership: upstream source root is the clone' ($srcRoot -eq 'C') "got=$srcRoot"

    # --- repo invariants ---
    foreach ($spec in $TargetSpecs) {
        $path = Join-Path $RepoRoot $spec.Src
        Test-Case ("repo file exists: " + $spec.Name) (Test-Path -LiteralPath $path) $path
        Test-Case ("owner declared: " + $spec.Name) (($spec.Owner -eq 'repo') -or ($spec.Owner -eq 'upstream')) "owner=$($spec.Owner)"
    }

    $controller = Join-Path $RepoRoot '.opencode\plugins\verifier-loop-controller.js'
    Test-Case 'repo file exists: verifier-loop-controller.js' (Test-Path -LiteralPath $controller) $controller

    Write-Host ""
    if ($script:selfFail -gt 0) {
        Write-Host "[install-vtl] SELFTEST FAIL $($script:selfFail)/$($script:selfTotal)" -ForegroundColor Red
        return 1
    }
    Write-Host "[install-vtl] SELFTEST PASS $($script:selfTotal)/$($script:selfTotal)" -ForegroundColor Green
    return 0
}

if ($SelfTest) {
    exit (Invoke-SelfTest)
}

# ============================================================
# Step 0. Resolve paths
# ============================================================
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$CloneDir = Join-Path $UserHome ".verifier-team-loop"
$GlobalConfigDir = Join-Path $UserHome ".config\opencode"
$AgentsDir = Join-Path $GlobalConfigDir "agents"
$SkillDir = Join-Path $GlobalConfigDir "skills\verifier-team-loop"
$BackupRoot = Join-Path $UserHome ".opencode-skill-backups\verifier-team-loop"
$MarkerPath = Join-Path $CloneDir ".version"
$ManifestPath = Join-Path $GlobalConfigDir ".verifier-team-loop-install.json"

$Targets = @()
foreach ($spec in $TargetSpecs) {
    $dstDir = if ($spec.Name -eq 'SKILL.md') { $SkillDir } else { $AgentsDir }
    $Targets += [pscustomobject]@{
        Name  = $spec.Name
        Owner = $spec.Owner
        Src   = $spec.Src
        Dst   = (Join-Path $dstDir $spec.Name)
    }
}

Write-Step "경로 확인"
Write-Step "  RepoRoot : $RepoRoot"
Write-Step "  RepoUrl  : $RepoUrl"
Write-Step "  Ref      : $Ref"
Write-Step "  Source   : $CloneDir"
Write-Step "  Agents   : $AgentsDir"
Write-Step "  Skill    : $SkillDir"
Write-Step "  Manifest : $ManifestPath"

# ============================================================
# Step 1. Prereq check
# ============================================================
Write-Step "선행 조건 검증"

try {
    $gitVersion = & git --version 2>&1
    if ($LASTEXITCODE -ne 0) { throw "git command failed" }
    Write-Step "  Git: $gitVersion"
} catch {
    Write-Error-Step "git not found in PATH. https://git-scm.com/ 또는 'winget install Git.Git'."
    exit 1
}

try {
    $ocVersion = (& opencode --version 2>&1 | Select-Object -First 1)
    if ($LASTEXITCODE -ne 0) { throw "opencode command failed" }
    Write-Step "  OpenCode: $ocVersion"
    if ($ocVersion -match '(\d+)\.(\d+)\.') {
        $ocMajor = [int]$Matches[1]
        $ocMinor = [int]$Matches[2]
        if (($ocMajor -lt 1) -or (($ocMajor -eq 1) -and ($ocMinor -lt 19))) {
            Write-Warn-Step "OpenCode 1.19 미만입니다. verifier-team-loop 는 permission.edit 경로 패턴이 필요합니다."
        }
    }
} catch {
    Write-Error-Step "opencode CLI not found. 'npm install -g opencode-ai' 또는 scripts/install-opencode.ps1."
    exit 1
}

# 비공개 repo 접근 확인 + ref 분류용 remote 목록. PowerShell 5.1 은 git stderr 를
# NativeCommandError 로 던지므로 이 블록만 $ErrorActionPreference 를 낮춘 뒤 복원한다.
$prevErrPref = $ErrorActionPreference
$ErrorActionPreference = "SilentlyContinue"
$probeOut = & git ls-remote --heads --tags $RepoUrl 2>&1 | Out-String
$probeExit = $LASTEXITCODE
$ErrorActionPreference = $prevErrPref

if ($probeExit -ne 0) {
    Write-Error-Step "비공개 저장소 접근 실패: $RepoUrl"
    Write-Error-Step "  git: $($probeOut.Trim())"
    Write-Error-Step "  해결 1: gh auth login 후 gh auth switch --user ezreal12"
    Write-Error-Step "  해결 2: git config --global credential.helper manager  (자격 증명 캐시)"
    exit 1
}

$RemoteRefs = @()
foreach ($line in ($probeOut -split "`n")) {
    $cols = $line.Trim() -split "`t"
    if ($cols.Count -ge 2) { $RemoteRefs += $cols[1] }
}
Write-Step "  저장소 접근: OK (비공개, 인증됨)"

# --- ref policy gate: 핀 고정 보장 ---
$policy = Get-RefPolicy -Value $Ref -RemoteRefs $RemoteRefs
Write-Step "  ref 정책: kind=$($policy.Kind) pinned=$($policy.Pinned) ($($policy.Reason))"
if ($policy.Blocked) {
    Write-Error-Step "ref 거부: $($policy.Reason)"
    Write-Error-Step "  예: -Ref $PinnedRef"
    exit 2
}
if ($policy.RequiresFloating -and (-not $AllowFloatingRef)) {
    Write-Error-Step "branch ref 는 재현성이 없습니다: $Ref"
    Write-Error-Step "  허용하려면 명시적으로 -AllowFloatingRef 를 추가하세요. 권장: 40-hex SHA."
    exit 2
}
if ($policy.RequiresFloating -and $AllowFloatingRef) {
    Write-Warn-Step "-AllowFloatingRef 활성: $Ref 는 이동할 수 있습니다. 설치된 HEAD 를 manifest 에 기록합니다."
}
if (($policy.Kind -eq 'tag') -and (-not $policy.Pinned)) {
    Write-Warn-Step "tag ref 는 upstream 에서 이동할 수 있습니다: $Ref (HEAD 는 manifest 에 기록)."
}

# --- ownership scope 표시 ---
Write-Step "소유권/배포 범위"
foreach ($t in $Targets) {
    $scope = Get-DeployScope -Owner $t.Owner -IncludeRepoOwned $IncludeRepoOwned.IsPresent
    $state = if ($scope.Deploy) { "deploy" } else { "skip" }
    Write-Step ("  [{0}] {1} owner={2}" -f $state, $t.Name, $t.Owner)
    if (-not $scope.Deploy) { Write-Step "        $($scope.Reason)" }
}

if ($DryRun) {
    Write-Step "[DRY-RUN] Step 0-1 통과. clone/복사는 하지 않았습니다."
    Write-Step "[DRY-RUN] 실 실행: .\scripts\install-verifier-team-loop.ps1"
    exit 0
}

# ============================================================
# Step 2. Clone or update source at $Ref
# ============================================================
Write-Step "소스 준비 (ref: $Ref)"

$ErrorActionPreference = "SilentlyContinue"

if (Test-Path -LiteralPath (Join-Path $CloneDir ".git")) {
    Write-Step "  기존 clone 발견: $CloneDir"
    & git -C $CloneDir fetch --tags --prune origin 2>&1 | Out-Null
    & git -C $CloneDir checkout --force $Ref 2>&1 | Out-Null
    if ($LASTEXITCODE -ne 0) {
        Write-Step "  checkout 실패 -> fetch origin $Ref 후 FETCH_HEAD 로 재시도"
        & git -C $CloneDir fetch origin $Ref 2>&1 | Out-Null
        & git -C $CloneDir checkout --force FETCH_HEAD 2>&1 | Out-Null
    }
} else {
    if (Test-Path -LiteralPath $CloneDir) {
        $ErrorActionPreference = $prevErrPref
        Write-Error-Step "디렉토리가 있으나 git repo 가 아닙니다: $CloneDir"
        Write-Error-Step "  내용을 확인한 뒤 직접 정리하고 다시 실행하세요."
        exit 1
    }
    Write-Step "  새 clone: $RepoUrl"
    & git clone $RepoUrl $CloneDir 2>&1 | Out-Null
    if (Test-Path -LiteralPath (Join-Path $CloneDir ".git")) {
        & git -C $CloneDir checkout --force $Ref 2>&1 | Out-Null
    }
}

$ErrorActionPreference = $prevErrPref

if (-not (Test-Path -LiteralPath (Join-Path $CloneDir ".git"))) {
    Write-Error-Step "clone 실패: $CloneDir\.git 없음"
    exit 1
}

# --- HEAD pin verification: fail closed ---
$ErrorActionPreference = "SilentlyContinue"
$headSha = (& git -C $CloneDir rev-parse HEAD 2>&1 | Select-Object -First 1)
$resolved = (& git -C $CloneDir rev-parse "$Ref^{commit}" 2>&1 | Select-Object -First 1)
$ErrorActionPreference = $prevErrPref
if ($null -ne $headSha) { $headSha = $headSha.ToString().Trim() }
if ($null -ne $resolved) { $resolved = $resolved.ToString().Trim() }

if (-not $resolved) {
    Write-Error-Step "ref 를 커밋으로 해석할 수 없습니다: $Ref"
    exit 2
}
if ($resolved -ne $headSha) {
    Write-Error-Step "ref/HEAD 불일치: ref=$Ref -> $resolved, HEAD=$headSha"
    exit 2
}
if ((Test-FullSha $Ref) -and ($headSha -ne $Ref.ToLower())) {
    Write-Error-Step "핀 검증 실패: 요청 SHA=$Ref, 실제 HEAD=$headSha"
    exit 2
}
Write-Step "  HEAD: $headSha (pinned check OK)"

# ============================================================
# Step 3. Verify the 3 payload files exist in source
# ============================================================
Write-Step "소스 배포물 검증"

$missing = @()
foreach ($t in $Targets) {
    $baselinePath = Join-Path $CloneDir $t.Src
    if (-not (Test-Path -LiteralPath $baselinePath)) {
        $missing += "upstream:$($t.Src)"
    }
    $root = Get-SourceRoot -Owner $t.Owner -RepoRoot $RepoRoot -CloneDir $CloneDir
    $srcPath = Join-Path $root $t.Src
    if (-not (Test-Path -LiteralPath $srcPath)) {
        $missing += "$($t.Owner):$($t.Src)"
    }
}
if ($missing.Count -gt 0) {
    Write-Error-Step "필수 파일이 없습니다: $($missing -join ', ')"
    Write-Error-Step "  baseline 또는 repo 구조가 바뀌었을 수 있습니다. ref=$Ref 확인."
    exit 1
}

Write-Step "  OK (3 payload files present)"

# --- ownership evidence: repo vs upstream baseline ---
Write-Step "repo vs upstream baseline"
foreach ($t in $Targets) {
    $repoPath = Join-Path $RepoRoot $t.Src
    $srcPath = Join-Path $CloneDir $t.Src
    if (Test-Path -LiteralPath $repoPath) {
        $repoHash = (Get-FileHash -LiteralPath $repoPath -Algorithm SHA256).Hash
        $srcHash = (Get-FileHash -LiteralPath $srcPath -Algorithm SHA256).Hash
        $verdict = if ($repoHash -eq $srcHash) { 'MATCH' } else { 'DIFF' }
        Write-Step ("  {0,-28} {1} repo={2} upstream={3}" -f $t.Name, $verdict, $repoHash.Substring(0, 12), $srcHash.Substring(0, 12))
    } else {
        Write-Warn-Step "repo 파일 없음: $repoPath"
    }
}

# ============================================================
# Step 4. Plan + overwrite gate (no silent overwrite)
# ============================================================
Write-Step "배포 계획 (덮어쓰기 가드)"

$managed = @{}
$installedAt = $null
if (Test-Path -LiteralPath $ManifestPath) {
    try {
        $existingManifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($existingManifest -and $existingManifest.files) {
            foreach ($prop in $existingManifest.files.PSObject.Properties) {
                if ($prop.Value -and $prop.Value.sha256) { $managed[$prop.Name] = [string]$prop.Value.sha256 }
            }
        }
        if ($existingManifest -and $existingManifest.installed_at) {
            try { $installedAt = [System.DateTimeOffset]::Parse([string]$existingManifest.installed_at).UtcDateTime } catch { $installedAt = $null }
        }
        Write-Step "  manifest 로드: $($managed.Count) managed file(s)"
    } catch {
        Write-Warn-Step "manifest 파싱 실패 - 빈 manifest 로 취급: $ManifestPath"
    }
} else {
    Write-Step "  manifest 없음 (첫 실행). 모든 기존 대상은 unmanaged 로 취급."
}

$plan = @()
foreach ($t in $Targets) {
    $scope = Get-DeployScope -Owner $t.Owner -IncludeRepoOwned $IncludeRepoOwned.IsPresent
    $sourceRoot = Get-SourceRoot -Owner $t.Owner -RepoRoot $RepoRoot -CloneDir $CloneDir
    $srcPath = Join-Path $sourceRoot $t.Src
    $srcHash = (Get-FileHash -LiteralPath $srcPath -Algorithm SHA256).Hash
    $dstExists = Test-Path -LiteralPath $t.Dst
    $dstHash = if ($dstExists) { (Get-FileHash -LiteralPath $t.Dst -Algorithm SHA256).Hash } else { '' }
    $dstTime = if ($dstExists) { (Get-Item -LiteralPath $t.Dst).LastWriteTimeUtc } else { $null }
    $dstNewer = ($dstExists -and $installedAt -and ($dstTime -gt $installedAt))
    $managedHash = if ($managed.ContainsKey($t.Name)) { $managed[$t.Name] } else { '' }

    if (-not $scope.Deploy) {
        $plan += [pscustomobject]@{ Target = $t; SrcHash = $srcHash; DstHash = $dstHash; Action = 'SKIP_REPO_OWNED'; Note = $scope.Reason }
        continue
    }

    $decision = Get-OverwriteDecision -DestExists $dstExists -SrcHash $srcHash -DestHash $dstHash -ManagedHash $managedHash -DestNewer $dstNewer -Force $Force.IsPresent
    $plan += [pscustomobject]@{ Target = $t; SrcHash = $srcHash; DstHash = $dstHash; Action = $decision.Code; Note = '' }
}

$blocked = @($plan | Where-Object { $_.Action -like 'BLOCKED_*' })
foreach ($p in $plan) {
    $line = "  {0,-22} {1}" -f $p.Action, $p.Target.Name
    if ($p.Note) { $line += " ($($p.Note))" }
    Write-Step $line
}

if ($blocked.Count -gt 0) {
    Write-Error-Step "덮어쓰기 차단: $($blocked.Count) file(s) 는 이 installer 가 만든 파일이 아니거나 더 최신입니다."
    foreach ($p in $blocked) {
        Write-Error-Step ("  {0}: {1}" -f $p.Action, $p.Target.Dst)
    }
    Write-Error-Step "  의도한 교체라면 -Force 를 추가하세요. repo-owned 대상은 -IncludeRepoOwned 도 필요합니다."
    exit 3
}

$toWrite = @($plan | Where-Object { ($_.Action -eq 'CREATE') -or ($_.Action -eq 'UPDATE_MANAGED') -or ($_.Action -eq 'ALLOW_FORCED') })

# ============================================================
# Step 5. Backup + copy
# ============================================================
if (-not (Test-Path -LiteralPath $AgentsDir)) {
    New-Item -ItemType Directory -Path $AgentsDir -Force | Out-Null
    Write-Step "  생성: $AgentsDir"
}
if (-not (Test-Path -LiteralPath $SkillDir)) {
    New-Item -ItemType Directory -Path $SkillDir -Force | Out-Null
    Write-Step "  생성: $SkillDir"
}

if ($toWrite.Count -eq 0) {
    Write-Step "  배포할 파일 없음 (repo-owned skip 또는 이미 최신)."
} else {
    $existing = @($toWrite | Where-Object { Test-Path -LiteralPath $_.Target.Dst })
    if ($existing.Count -gt 0) {
        $bakDir = Join-Path $BackupRoot ("bak.{0:yyyyMMdd-HHmmss}" -f (Get-Date))
        New-Item -ItemType Directory -Path $bakDir -Force | Out-Null
        foreach ($p in $existing) {
            Copy-Item -LiteralPath $p.Target.Dst -Destination (Join-Path $bakDir (Split-Path -Leaf $p.Target.Dst)) -Force
        }
        Write-Step "  백업 생성: $bakDir ($($existing.Count)개)"
        $baks = @(Get-ChildItem -LiteralPath $BackupRoot -Directory -Filter "bak.*" -ErrorAction SilentlyContinue |
                  Sort-Object LastWriteTime -Descending)
        if ($baks.Count -gt 3) {
            $baks | Select-Object -Skip 3 | ForEach-Object {
                Remove-Item -LiteralPath $_.FullName -Recurse -Force
                Write-Step "  오래된 백업 삭제: $($_.Name)"
            }
        }
    }
    foreach ($p in $toWrite) {
        $sourceRoot = Get-SourceRoot -Owner $p.Target.Owner -RepoRoot $RepoRoot -CloneDir $CloneDir
        $srcPath = Join-Path $sourceRoot $p.Target.Src
        Copy-Item -LiteralPath $srcPath -Destination $p.Target.Dst -Force
        $tag = if ($p.Action -eq 'ALLOW_FORCED') { "강제 복사" } else { "복사" }
        Write-Step "  $tag ($($p.Action)): $($p.Target.Src) -> $($p.Target.Dst)" "Green"
    }
}

# ============================================================
# Step 6. Verify by observation
# ============================================================
Write-Step "배포 검증"

$verifyOk = $true
$verifiedNames = @()
foreach ($p in $plan) {
    $t = $p.Target
    if ($p.Action -eq 'SKIP_REPO_OWNED') {
        Write-Step "  SKIP $($t.Name) (repo-owned)"
        continue
    }
    if (-not (Test-Path -LiteralPath $t.Dst)) {
        if ($p.Action -eq 'CREATE') {
            Write-Error-Step "  누락: $($t.Dst)"
            $verifyOk = $false
        }
        continue
    }
    $size = (Get-Item -LiteralPath $t.Dst).Length
    if ($size -lt 100) {
        Write-Error-Step "  너무 작음 ($size bytes): $($t.Dst)"
        $verifyOk = $false
        continue
    }
    $sourceRoot = Get-SourceRoot -Owner $t.Owner -RepoRoot $RepoRoot -CloneDir $CloneDir
    $srcHash = (Get-FileHash -LiteralPath (Join-Path $sourceRoot $t.Src) -Algorithm SHA256).Hash
    $dstHash = (Get-FileHash -LiteralPath $t.Dst -Algorithm SHA256).Hash
    if ($srcHash -ne $dstHash) {
        Write-Error-Step "  해시 불일치: $($t.Dst)"
        $verifyOk = $false
        continue
    }
    $verifiedNames += $t.Name
    Write-Step "  OK $($t.Dst) ($size bytes)" "Green"
}

if (-not $verifyOk) {
    Write-Error-Step "검증 실패. 배포 상태를 확인하세요."
    exit 1
}

# ============================================================
# Step 7. Record marker + install manifest
# ============================================================
Set-Content -LiteralPath $MarkerPath -Value $headSha -Encoding ASCII -NoNewline
Write-Step "  version marker: $MarkerPath ($headSha)"

$filesOut = @{}
foreach ($name in $managed.Keys) {
    $filesOut[$name] = @{ sha256 = $managed[$name] }
}
foreach ($t in $Targets) {
    if (-not (Test-Path -LiteralPath $t.Dst)) { continue }
    $p = $plan | Where-Object { $_.Target.Name -eq $t.Name } | Select-Object -First 1
    if ($p -and (($p.Action -eq 'SKIP_REPO_OWNED') -or ($p.Action -like 'BLOCKED_*'))) { continue }
    $filesOut[$t.Name] = @{
        sha256 = (Get-FileHash -LiteralPath $t.Dst -Algorithm SHA256).Hash
        owner  = $t.Owner
        dest   = $t.Dst
        source = $t.Src
        source_root = $(if ($t.Owner -eq 'repo') { 'repo' } else { 'upstream' })
    }
}
$manifestOut = @{
    schema       = 1
    ref          = $Ref
    head         = $headSha
    repo_url     = $RepoUrl
    installed_at = (Get-Date).ToUniversalTime().ToString('o')
    files        = $filesOut
}
$manifestJson = $manifestOut | ConvertTo-Json -Depth 6
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($ManifestPath, $manifestJson, $utf8NoBom)
Write-Step "  install manifest: $ManifestPath ($($filesOut.Count) file(s))"

# best-effort: OpenCode 가 실제로 인식하는지. startup 1회 스캔이므로 재시작 전에는 안 보일 수 있다.
$ErrorActionPreference = "SilentlyContinue"
$skillOut = & opencode debug skill 2>&1 | Out-String
$ErrorActionPreference = $prevErrPref
if ($skillOut -match 'verifier-team-loop') {
    Write-Step "  OpenCode skill 인식: verifier-team-loop" "Green"
} else {
    Write-Warn-Step "OpenCode 가 아직 verifier-team-loop 를 나열하지 않았습니다. TUI 재시작 후 재확인하세요."
}

# ============================================================
# Step 8. Summary
# ============================================================
Write-Step "완료 (ref: $Ref, HEAD: $headSha)" "Green"
Write-Step "  deployed : $($toWrite.Count) file(s)"
Write-Step "  verified : $($verifiedNames.Count) file(s)"
Write-Step "  소유권    : lead/member/skill = repo-owned (canonical deployer: scripts/sync-global-config.ps1)"
Write-Step '다음: .\scripts\sync-global-config.ps1; if ($?) { .\scripts\sync-global-config.ps1 -Verify }'
Write-Step "로그: $Script:LogFile"
exit 0
