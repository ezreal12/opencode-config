# scripts/install-opencode.ps1
# ============================================================
# OpenCode 설치기 — MiniMax thinking effort fork 우선
# (Windows PowerShell 5.1 호환, UTF-8 BOM)
#
# 용도:
#   우리 프로젝트가 권장하는 OpenCode 를 설치한다.
#
#   1순위 — private fork (MiniMax M3.1 thinking effort 제어)
#     https://github.com/ezreal12/opencode-bun144-thinking-effort
#     gh 로 접근 가능하면 clone -> 빌드 -> 설치.
#
#   2순위 — fork 접근 불가
#     (gh 미설치 / 로그인 없음 / 권한 없음 / 클론 실패 / 빌드 실패)
#     -> 사용자가 직접 설치한 opencode 가 있는지 확인.
#     -> 있으면 그 버전으로 계속 진행 (exit 0).
#     -> 없으면 설치를 강제하고 종료 (exit 1).
#
# 함께 하는 일:
#   1. prereq 검증 (git / node / npm 은 필수, gh / bun 은 선택)
#   2. gh 인증 상태 + fork 저장소 접근 판정
#   3. (접근 가능) clone -> bun install -> 빌드 -> 배치 -> PATH 등록 -> 검증
#   4. (접근 불가) 셀프 설치본 확인. 없으면 강제 종료.
#
# 포크 빌드 산출물 규칙:
#   - OPENCODE_CHANNEL=minimax 로 빌드한다. 이 채널은 npm 에 없으므로
#     내부 업데이트 조회가 실패한다. 그 결과 `opencode upgrade` 가
#     공식 바이너리로 덮어쓰지 않는다.
#     (installation/index.ts:74 — NPM_TAG = InstallationChannel)
#   - OPENCODE_VERSION 로 포크임을 표시한다.
#   - OPENCODE_DISABLE_AUTOUPDATE=1 을 사용자 환경변수로 둔다 (이중 안전망).
#
# 멱등: 여러 번 실행해도 OK. 같은 버전이 있으면 건너뛴다.
# 재실행: .\scripts\install-opencode.ps1
# 미리보기: .\scripts\install-opencode.ps1 -DryRun
# 상세 로그: -VerboseOutput
#
# fork 경로 선행 조건:
#   - gh CLI 로그인 (활성 계정에 private 저장소 접근 권한 필요)
#   - bun 1.4.4+ (모노레포 빌드. packages/script/src/index.ts 가 bun@^1.4.4 요구)
#   - 디스크 약 2 GB (node_modules)
#   - Visual Studio Build Tools 의 C++ 워크로드 (선택. 없으면
#     tree-sitter-powershell 네이티브 빌드만 건너뛴다)
#
# 옵션:
#   -BuildNative      설치 스크립트를 실행한다 (Visual Studio 필요)
#   -SkipWebUi        웹 화면 묶음을 빌드에서 제외한다 (빌드 시간 단축)
#   -ForceFallback    fork 경로를 건너뛰고 셀프 설치 경로로 간다 (시험용)
#   -SourceDir        클론 위치 지정 (기본: ~/.opencode-fork-src)
#   -InstallDir       설치 위치 지정 (기본: ~/.opencode/bin)
#
# 2026-10-21 첫 작성.
# ============================================================

[CmdletBinding()]
param(
    [switch]$VerboseOutput,
    [switch]$DryRun,
    [switch]$SkipWebUi,
    [switch]$ForceFallback,
    [switch]$BuildNative,
    [string]$SourceDir = "",
    [string]$InstallDir = ""
)

$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-opencode-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

# ── 상수 ──────────────────────────────────────────────────────────
$ForkOwner        = "ezreal12"
$ForkRepo         = "opencode-bun144-thinking-effort"
$ForkUrl          = "https://github.com/$ForkOwner/$ForkRepo.git"
$ForkWebUrl       = "https://github.com/$ForkOwner/$ForkRepo"
$ForkBranch       = "main"
$ForkBaseVersion  = "1.19.4"
$RequiredBunVersion = "1.4.4"
$ForkChannel      = "minimax"
$ForkVersion      = "1.19.4+minimax.3"
$OfficialVersion  = "1.19.4"
$UserBinDir       = ".opencode\bin"

# ── 출력 헬퍼 ────────────────────────────────────────────────────
function Write-Step {
    param([string]$Message)
    Write-Host "[install-opencode] $Message" -ForegroundColor Cyan
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
}

function Write-Warn-Step {
    param([string]$Message)
    Write-Host "[install-opencode] WARN: $Message" -ForegroundColor Yellow
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] WARN: $Message"
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-opencode] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

function Write-Detail {
    param([string]$Message)
    if ($VerboseOutput) {
        Write-Host "               $Message" -ForegroundColor DarkGray
    }
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
}

# ── 네이티브 명령 실행 헬퍼 ──────────────────────────────────────
# PowerShell 5.1 에서 네이티브 명령의 stderr 가 terminating error 가 된다.
# (저장소 §15 — bunx ANSI 문제와 같은 뿌리) 여기서 일괄 처리한다.
function Invoke-Cmd {
    param(
        [Parameter(Mandatory = $true)][string]$Exe,
        [string[]]$CmdArgs = @(),
        [string]$WorkingDirectory = ""
    )
    $prev = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    $pushed = $false
    $code = 127
    $raw = $null
    try {
        # 실행 파일이 없으면 $LASTEXITCODE 는 이전 명령의 값이라 오판한다.
        if (-not (Get-Command $Exe -ErrorAction SilentlyContinue)) {
            return @{ Output = "$Exe 를 PATH 에서 찾지 못함"; ExitCode = 127 }
        }
        if ($WorkingDirectory) {
            Push-Location -LiteralPath $WorkingDirectory
            $pushed = $true
        }
        $raw = & $Exe @CmdArgs 2>&1
        $code = $LASTEXITCODE
    } finally {
        if ($pushed) { Pop-Location }
        $ErrorActionPreference = $prev
    }
    $text = ""
    if ($raw) { $text = ($raw | Out-String).Trim() }
    return @{ Output = $text; ExitCode = $code }
}

# ── fork 접근 판정 ───────────────────────────────────────────────
# 반환: @{ Ok = $true/$false ; Reason = "..." ; Account = "..." }
function Test-ForkAccess {
    if ($ForceFallback) {
        return @{ Ok = $false; Reason = "-ForceFallback 로 강제된 우회 경로"; Account = "" }
    }

    $gh = Get-Command gh -ErrorAction SilentlyContinue
    if (-not $gh) {
        return @{ Ok = $false; Reason = "gh CLI 가 PATH 에 없음"; Account = "" }
    }

    $auth = Invoke-Cmd -Exe "gh" -CmdArgs @("auth", "status")
    if ($auth.ExitCode -ne 0) {
        return @{ Ok = $false; Reason = "gh 로그인 상태가 아님 ('gh auth login' 필요)"; Account = "" }
    }

    $account = ""
    $who = Invoke-Cmd -Exe "gh" -CmdArgs @("api", "user", "--jq", ".login")
    if ($who.ExitCode -eq 0) { $account = $who.Output }
    if (-not $account) { $account = "(확인 불가)" }

    $view = Invoke-Cmd -Exe "gh" -CmdArgs @("repo", "view", "$ForkOwner/$ForkRepo", "--json", "name,visibility")
    if ($view.ExitCode -ne 0) {
        return @{
            Ok = $false
            Reason = "활성 계정 '$account' 이(가) private 저장소에 접근할 수 없음"
            Account = $account
        }
    }

    return @{ Ok = $true; Reason = "접근 가능"; Account = $account }
}

# ================================================================
# Step 0. 경로 결정
# ================================================================
Write-Step "경로 결정 중"

$RepoRoot = Split-Path -Parent $PSScriptRoot
$UserHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
if (-not $SourceDir) { $SourceDir = Join-Path $UserHome ".opencode-fork-src" }
$customInstall = [bool]$InstallDir
if (-not $InstallDir) { $InstallDir = Join-Path $UserHome $UserBinDir }
$UserBin = $InstallDir
$ForkBinary = Join-Path $UserBin "opencode.exe"

Write-Step "  Repo root   : $RepoRoot"
Write-Step "  Fork URL    : $ForkUrl"
Write-Step "  Source dir  : $SourceDir"
Write-Step "  Install dir : $UserBin"

# ================================================================
# Step 1. 선행 조건 검증
# ================================================================
Write-Step "선행 조건 검증"

$hardOk = $true

try {
    $gitVersion = (Invoke-Cmd -Exe "git" -CmdArgs @("--version")).Output
    Write-Step "  Git   : $gitVersion"
} catch {
    Write-Error-Step "git 를 PATH 에서 찾지 못함. https://git-scm.com/ 참고."
    $hardOk = $false
}

try {
    $nodeVersion = (Invoke-Cmd -Exe "node" -CmdArgs @("--version")).Output
    Write-Step "  Node  : $nodeVersion"
} catch {
    Write-Error-Step "node 를 PATH 에서 찾지 못함. https://nodejs.org/ 참고 (18+ 필요)."
    $hardOk = $false
}

try {
    $npmVersion = (Invoke-Cmd -Exe "npm" -CmdArgs @("--version")).Output
    Write-Step "  npm   : $npmVersion"
} catch {
    Write-Error-Step "npm 을 PATH 에서 찾지 못함. Node.js 와 함께 설치된다."
    $hardOk = $false
}

$ghCmd = Get-Command gh -ErrorAction SilentlyContinue
if ($ghCmd) {
    $ghVersion = (Invoke-Cmd -Exe "gh" -CmdArgs @("--version")).Output
    Write-Step "  gh    : $ghVersion"
} else {
    Write-Warn-Step "  gh    : 없음. fork 설치 대신 셀프 설치 경로로 진행한다."
}

$bunCmd = Get-Command bun -ErrorAction SilentlyContinue
$bunOk = $false
if ($bunCmd) {
    $bunVersion = ((Invoke-Cmd -Exe "bun" -CmdArgs @("--version")).Output).Trim()
    Write-Step "  bun   : $bunVersion (빌드 요구: >= $RequiredBunVersion)"
    try {
        if ([version]$bunVersion -ge [version]$RequiredBunVersion) {
            $bunOk = $true
        } else {
            Write-Warn-Step "  bun 이 $RequiredBunVersion 미만이다. fork 빌드는 bun@^$RequiredBunVersion 을 요구한다 (packages/script/src/index.ts)."
            Write-Warn-Step "          1.4.4 이상을 PATH 앞에 두지 않으면 빌드가 'requires bun@^$RequiredBunVersion' 로 실패한다."
        }
    } catch {
        Write-Warn-Step "  bun 버전을 해석하지 못했다: '$bunVersion'"
    }
} else {
    Write-Warn-Step "  bun   : 없음. fork 빌드에 필요하다. https://bun.sh/ 참고."
}

$vsWhere = "C:\Program Files (x86)\Microsoft Visual Studio\Installer\vswhere.exe"
$hasVs = $false
if (Test-Path -LiteralPath $vsWhere) {
    $vsOut = (Invoke-Cmd -Exe $vsWhere -CmdArgs @("-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath")).Output
    if ($vsOut) { $hasVs = $true }
}
if ($hasVs) {
    Write-Step "  VS C++ : 탐지됨 (네이티브 의존성 빌드 가능)"
} else {
    Write-Warn-Step "  VS C++ : 없음. tree-sitter-powershell 네이티브 빌드를 건너뛴다."
    Write-Warn-Step "           이 패키지는 WASM 문법을 함께 배포한다. PowerShell 구문 강조만 약해진다."
    Write-Warn-Step "           C++ 워크로드가 있으면 'winget install Microsoft.VisualStudio.2022.BuildTools' 후 -BuildNative 로 실행하라."
}

if (-not $hardOk) {
    Write-Error-Step "선행 조건 검증 실패."
    exit 1
}

# ================================================================
# Step 2. fork 접근 판정
# ================================================================
Write-Step "fork 저장소 접근 판정 중"

$access = Test-ForkAccess
Write-Step "  대상      : $ForkWebUrl"
Write-Step "  판정      : $($access.Reason)"
if ($access.Account) { Write-Step "  활성 계정 : $($access.Account)" }

# bun 이 1.4.4 미만이면 빌드 wrapper(packages/script/src/index.ts)가
# 'requires bun@^1.4.4' 로 실패한다. clone/install 시간을 낭비하지 않도록
# fork 경로를 건너뛰고 fallback 으로 간다. (DryRun 은 그대로 진행)
if ($access.Ok -and -not $bunOk -and -not $DryRun) {
    Write-Warn-Step "fork 접근은 가능하지만 bun 이 $RequiredBunVersion 미만이다. fork 빌드를 건너뛴다."
    $access = @{ Ok = $false; Reason = "bun < $RequiredBunVersion (빌드는 bun@^$RequiredBunVersion 필요)"; Account = $access.Account }
}

$forkInstalled = $false
$installedVersion = ""

if ($access.Ok) {
    # ────────────────────────────────────────────────────────────
    # Step 3-A. fork 설치
    # ────────────────────────────────────────────────────────────
    Write-Step "fork 설치 시작"

    if ($DryRun) {
        Write-Step "  [DryRun] clone $ForkUrl -> $SourceDir (branch $ForkBranch)"
        Write-Step "  [DryRun] bun install"
        Write-Step "  [DryRun] bun run build --single (channel=$ForkChannel version=$ForkVersion)"
        Write-Step "  [DryRun] 배치 -> $ForkBinary"
    } else {
        # ── 클론 ──
        $sourceReady = $false
        if (Test-Path -LiteralPath $SourceDir) {
            if (Test-Path -LiteralPath (Join-Path $SourceDir ".git")) {
                Write-Step "  기존 클론 있음. origin/$ForkBranch 로 갱신 시도."
                $fetch = Invoke-Cmd -Exe "git" -CmdArgs @("-C", $SourceDir, "fetch", "--depth", "1", "origin", $ForkBranch)
                if ($fetch.ExitCode -eq 0) {
                    $reset = Invoke-Cmd -Exe "git" -CmdArgs @("-C", $SourceDir, "reset", "--hard", "origin/$ForkBranch")
                    if ($reset.ExitCode -eq 0) {
                        Write-Step "  갱신 완료: origin/$ForkBranch"
                        $sourceReady = $true
                    }
                }
                if (-not $sourceReady) {
                    Write-Step "  갱신 실패. 폴더를 지우고 다시 클론한다."
                    Remove-Item -LiteralPath $SourceDir -Recurse -Force -ErrorAction SilentlyContinue
                }
            } else {
                Write-Step "  기존 폴더가 git 저장소가 아니다. 지우고 다시 클론한다."
                Remove-Item -LiteralPath $SourceDir -Recurse -Force -ErrorAction SilentlyContinue
            }
        }

        if (-not $sourceReady) {
            New-Item -ItemType Directory -Path (Split-Path -Parent $SourceDir) -Force | Out-Null
            $clone = Invoke-Cmd -Exe "gh" -CmdArgs @(
                "repo", "clone", "$ForkOwner/$ForkRepo", $SourceDir,
                "--", "--branch", $ForkBranch, "--depth", "1"
            )
            if ($clone.ExitCode -ne 0) {
                Write-Warn-Step "  클론 실패: $($clone.Output)"
                $access = @{ Ok = $false; Reason = "클론 실패"; Account = $access.Account }
            } else {
                Write-Step "  클론 완료: $SourceDir"
                $sourceReady = $true
            }
        }

        if ($sourceReady) {
            # ── 의존성 설치 ──
            Write-Step "  bun install 실행 중 (모노레포. 수 분 걸릴 수 있다)"
            $installArgs = @("install")
            # 설치 스크립트를 건너뛴다. Visual Studio 가 없으면 네이티브 빌드가 되돌아온다.
            if (-not $BuildNative -or -not $hasVs) { $installArgs += "--ignore-scripts" }
            $install = Invoke-Cmd -Exe "bun" -CmdArgs $installArgs -WorkingDirectory $SourceDir
            if ($install.ExitCode -ne 0) {
                Write-Warn-Step "  bun install 실패: $($install.Output)"
                $access = @{ Ok = $false; Reason = "bun install 실패"; Account = $access.Account }
            } else {
                # ── 빌드 ──
                Write-Step "  빌드 실행 중 (OPENCODE_CHANNEL=$ForkChannel OPENCODE_VERSION=$ForkVersion)"
                $env:OPENCODE_CHANNEL = $ForkChannel
                $env:OPENCODE_VERSION = $ForkVersion
                $buildArgs = @("run", "--cwd", "packages/opencode", "build", "--single")
                if ($SkipWebUi) { $buildArgs += "--skip-embed-web-ui" }
                $build = Invoke-Cmd -Exe "bun" -CmdArgs $buildArgs -WorkingDirectory $SourceDir
                if ($build.ExitCode -ne 0) {
                    Write-Warn-Step "  빌드 실패: $($build.Output)"
                    $access = @{ Ok = $false; Reason = "빌드 실패"; Account = $access.Account }
                } else {
                    Write-Detail "빌드 로그: $($build.Output)"

                    # ── 산출물 배치 ──
                    $built = Get-ChildItem -Path (Join-Path $SourceDir "packages\opencode\dist") -Recurse -Filter "opencode*" -File -ErrorAction SilentlyContinue |
                        Where-Object { $_.Name -eq "opencode" -or $_.Name -eq "opencode.exe" } |
                        Select-Object -First 1
                    if (-not $built) {
                        Write-Warn-Step "  빌드 산출물을 찾지 못함."
                        $access = @{ Ok = $false; Reason = "빌드 산출물 없음"; Account = $access.Account }
                    } else {
                        New-Item -ItemType Directory -Path $UserBin -Force | Out-Null
                        # A running opencode keeps its .exe locked, so Copy-Item -Force fails. Windows still lets a
                        # running image be renamed: move the old binary aside (no process is killed), then place the new one.
                        if (Test-Path -LiteralPath $ForkBinary) {
                            $aside = "$ForkBinary.prev-$(Get-Date -Format yyyyMMddHHmmss)"
                            try { Move-Item -LiteralPath $ForkBinary -Destination $aside -Force -ErrorAction Stop }
                            catch { Write-Warn-Step "  기존 바이너리를 옮기지 못함: $($_.Exception.Message)" }
                        }
                        Copy-Item -LiteralPath $built.FullName -Destination $ForkBinary -Force
                        Write-Step "  배치 완료: $ForkBinary"

                        # ── 기존 전역 설치본 대체 ──
                        if ($customInstall) {
                            Write-Step "  사용자 지정 설치 경로라 PATH 와 사용자 환경변수를 건드리지 않는다."
                            Write-Warn-Step "  OPENCODE_DISABLE_AUTOUPDATE 와 OPENCODE_DISABLE_CHANNEL_DB 도 설정되지 않는다."
                            Write-Warn-Step "  그러면 자동 갱신 알림이 살아 있고 세션 기록이 opencode-minimax.db 로 분리된다."
                        } else {
                            # npm 전역 설치본이 남아 있으면 `opencode` 명령이 그쪽을 먼저 잡는다.
                            $npmGlobal = Invoke-Cmd -Exe "npm" -CmdArgs @("ls", "-g", "--depth=0")
                            if ($npmGlobal.Output -match "opencode-ai@") {
                                Write-Step "  npm 전역 opencode-ai 발견. 제거해서 포크로 대체한다."
                                $un = Invoke-Cmd -Exe "npm" -CmdArgs @("uninstall", "-g", "opencode-ai")
                                if ($un.ExitCode -eq 0) {
                                    Write-Step "  npm 전역 opencode-ai 제거 완료"
                                } else {
                                    Write-Warn-Step "  npm 제거 실패: $($un.Output)"
                                }
                            } else {
                                Write-Step "  npm 전역 opencode-ai 없음. 대체할 대상이 없다."
                            }

                            # PATH 맨 앞에 넣는다. 뒤에 넣으면 npm 래퍼가 먼저 잡힌다.
                            $userPath = [Environment]::GetEnvironmentVariable("PATH", "User")
                            $parts = @()
                            if ($userPath) {
                                $userBinNorm = $UserBin.TrimEnd('\', '/').ToLowerInvariant()
                                $parts = @($userPath -split ';' | Where-Object { $_ -and $_.TrimEnd('\', '/').ToLowerInvariant() -ne $userBinNorm })
                            }
                            [Environment]::SetEnvironmentVariable("PATH", (@($UserBin) + $parts) -join ';', "User")
                            Write-Step "  PATH 맨 앞 등록: $UserBin (새 터미널 필요)"

                            [Environment]::SetEnvironmentVariable("OPENCODE_DISABLE_AUTOUPDATE", "1", "User")
                            Write-Step "  OPENCODE_DISABLE_AUTOUPDATE=1 설정 (자동 갱신 알림 차단)"
                            [Environment]::SetEnvironmentVariable("OPENCODE_DISABLE_CHANNEL_DB", "1", "User")
                            Write-Step "  OPENCODE_DISABLE_CHANNEL_DB=1 설정 (기존 opencode.db 를 공유한다)"
                            Write-Step "    채널이 latest/beta/prod 가 아니면 기본값은 opencode-<채널>.db 로 분리된다."
                            Write-Step "    이 변수를 두면 기존 세션 기록이 보존된다."
                        }

                        $forkInstalled = $true
                    }
                }
            }
        }
    }
} else {
    Write-Warn-Step "fork 경로 건너뜀: $($access.Reason)"
}

# ================================================================
# Step 4. 결과 판정
# ================================================================
Write-Step "설치 상태 확인"

$ocCmd = $null
if ($DryRun -and $access.Ok) {
    Write-Step "[DryRun] fork 설치가 끝나면 다음이 성립한다."
    Write-Step "  버전      : $ForkVersion"
    Write-Step "  설치 경로 : $ForkBinary"
    Write-Step "  채널      : $ForkChannel (opencode upgrade 가 공식 빌드로 덮어쓰지 않는다)"
    $forkInstalled = $true
    $installedVersion = $ForkVersion
}

# fork 를 설치했다면 PATH 반영 전에 직접 바이너리를 확인한다.
if ($forkInstalled) {
    if (-not $DryRun) {
        $raw = (Invoke-Cmd -Exe $ForkBinary -CmdArgs @("--version"))
        $installedVersion = $raw.Output
        Write-Step "  설치됨: $installedVersion (fork, 채널 $ForkChannel)"
        if ($installedVersion -ne $ForkVersion) {
            Write-Warn-Step "  버전 문자열이 기대값과 다르다: 기대 '$ForkVersion' / 실제 '$installedVersion'"
        }
    }
} else {
    # ────────────────────────────────────────────────────────────
    # fallback — 사용자가 직접 설치한 opencode 를 확인한다.
    # ────────────────────────────────────────────────────────────
    $ocCmd = Get-Command opencode -ErrorAction SilentlyContinue
    if ($ocCmd) {
        $raw = Invoke-Cmd -Exe "opencode" -CmdArgs @("--version")
        $installedVersion = $raw.Output
        Write-Step "  기존 설치본 사용: $installedVersion"
        Write-Warn-Step "  fork 기능(방향키 강도 조절 / ctrl+o 전용 창)은 쓸 수 없다."
        Write-Warn-Step "  그래도 MiniMax M3.1 강도 5단계는 opencode.jsonc 의 reasoning_options 설정으로 동작한다."
    } else {
        Write-Error-Step "opencode 가 설치되어 있지 않다."
        Write-Error-Step "아래 둘 중 하나로 직접 설치한 뒤 이 스크립트를 다시 실행하라."
        Write-Error-Step "  1) 공식 빌드 : npm install -g opencode-ai@$OfficialVersion"
        Write-Error-Step "  2) fork 빌드 : $ForkWebUrl 를 gh 로 클론한 뒤 빌드"
        Write-Error-Step "fork 접근이 필요하면 'gh auth login' 후 활성 계정을 확인하라."
        Write-Error-Step "  gh auth switch --user $ForkOwner"
        exit 1
    }
}

if ($DryRun) {
    Write-Step "  다음 단계 : .\scripts\install-omo.ps1  (DryRun 모드 — 실제 변경 없음)"
    exit 0
}

# ================================================================
# Step 5. 요약
# ================================================================
Write-Step "완료"
Write-Step "  버전      : $installedVersion"
Write-Step "  설치 경로 : $(if ($forkInstalled) { $ForkBinary } else { $ocCmd.Source })"
Write-Step "  fork 저장소: $ForkWebUrl"
Write-Step ""
Write-Step "다음 단계: .\scripts\install-omo.ps1"
exit 0
