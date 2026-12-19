# scripts/install-omo.ps1
# ����������������������������������������������������������������������������������������������������������������������������������������
# oh-my-openagent ��ġ ��ũ��Ʈ (Windows PowerShell 5.1 ȣȯ)
#
# 용도: oh-my-openagent v5 stable(5.1.10)를 opencode plugin으로 설치 + 프로젝트 정책 동기화.
# 2026-10-03: v5.1.10 명시 핀. AGENTS.md §2 정책. f50b95c commit 메시지의 "별도 정밀 커밋으로 처리 예정" 이행.
# 이슈 회피는 AGENTS.md §2 "default agent" 절의 3중 설정 조합 (default_agent: "OpenCode-Builder" + sisyphus_agent.default_builder_enabled: true + agent_order) 으로 충분.
# - OpenCode >= 1.4.0 �ʿ�
# - Bun >= 1.4.0 �ʿ�
# - MINIMAX_API_KEY ȯ�溯�� �ʿ� (������ ����)
#
# ��: ���� �� �����ص� ���� (installer ��ü�� idempotent).

[CmdletBinding()]
param(
    [switch]$SkipInstall,    # ��ġ �ǳʶٰ� doctor�� ����
    [switch]$VerboseOutput   # �� �α�
)

# PowerShell 5.1 호환: UTF-8 출력 + 영구 환경변수 명시 (bunx ANSI escape 깨짐 방지)
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = "Stop"
$Script:LogFile = Join-Path $env:TEMP "install-omo-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"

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
    Write-Host "[install-omo] $Message" -ForegroundColor Cyan
    if ($VerboseOutput) {
        Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] $Message"
    }
}

function Write-Error-Step {
    param([string]$Message)
    Write-Host "[install-omo] ERROR: $Message" -ForegroundColor Red
    Add-Content -Path $Script:LogFile -Value "[$(Get-Date -Format 'o')] ERROR: $Message"
}

# ���� 1. ���� ���� ��������������������������������������������������������������������������������������������������������
Write-Step "���� ���� ����"

# Bun Ȯ��
try {
    $bunVersion = Invoke-Native { & bun --version 2>&1 }
    if ($LASTEXITCODE -ne 0) {
        throw "bun command failed"
    }
    Write-Step "  Bun: $bunVersion"

    # ���� �� (semver). 1.4.0 �̻� �ʿ�.
    $parts = $bunVersion.Trim() -split '\.'
    $major = [int]$parts[0]
    $minor = [int]$parts[1]
    $patch = [int]$parts[2]
    if ($major -lt 1 -or ($major -eq 1 -and $minor -lt 4)) {
        throw "Bun >= 1.4.0 �ʿ�. ����: $bunVersion. (https://bun.sh)"
    }
} catch {
    Write-Error-Step "Bun �̼�ġ �Ǵ� ���� ����. ��ġ: irm bun.sh/install.ps1 | iex"
    exit 1
}

# OpenCode Ȯ��
try {
    $ocVersion = Invoke-Native { & opencode --version 2>&1 }
    if ($LASTEXITCODE -ne 0) {
        throw "opencode command failed"
    }
    Write-Step "  OpenCode: $ocVersion"

    # ���� �� (semver). 1.4.0 �̻� �ʿ�.
    $ocClean = ($ocVersion | Select-String -Pattern '\d+\.\d+\.\d+' -AllMatches).Matches[0].Value
    if ($ocClean) {
        $parts = $ocClean -split '\.'
        $major = [int]$parts[0]
        $minor = [int]$parts[1]
        if ($major -lt 1 -or ($major -eq 1 -and $minor -lt 4)) {
            throw "OpenCode >= 1.4.0 �ʿ�. ����: $ocVersion"
        }
    }
} catch [System.Management.Automation.RuntimeException] {
    Write-Error-Step $_.Exception.Message
    Write-Error-Step "��ġ: https://opencode.ai/docs"
    exit 1
} catch {
    Write-Error-Step "OpenCode �̼�ġ. ��ġ: https://opencode.ai/docs"
    exit 1
}

# tmux Ȯ�� (Team Mode / tmux_visualization ��� �� �ʿ�)
# Windows�� ��� winget���� arndawg/tmux-windows (3.6a-win32.7) ��ġ.
# winget �̼�ġ �� (Windows Server ��) ��ġ�� �ǳʶٰ� doctor�� warn�� ����.
Write-Step "tmux Ȯ�� (Team Mode tmux_visualization��)"
$tmuxBin = Get-Command tmux -ErrorAction SilentlyContinue
if ($tmuxBin) {
    $tmuxVersion = Invoke-Native { & tmux -V 2>&1 }
    Write-Step "  tmux: $tmuxVersion ($($tmuxBin.Source))"
} else {
    Write-Host "  [INFO] tmux �̼�ġ. team_mode.tmux_visualization=true������ pane �ð�ȭ�� ��Ÿ�� fallback." -ForegroundColor Yellow

    # winget ��� ���� �� �ڵ� ��ġ �õ� (best-effort)
    $wingetBin = Get-Command winget -ErrorAction SilentlyContinue
    if ($wingetBin) {
        Write-Step "  winget �߰�. tmux-windows �ڵ� ��ġ �õ� (best-effort)"
        Invoke-Native { & winget install arndawg.tmux-windows --accept-package-agreements --accept-source-agreements --scope user 2>&1 } | Out-Null
        if ($LASTEXITCODE -eq 0) {
            Write-Host "  [OK] tmux-windows ��ġ �Ϸ� (PATH ���ΰ�ħ �� ��� ����)" -ForegroundColor Green
        } else {
            Write-Host "  [WARN] tmux-windows �ڵ� ��ġ ���� (exit=$LASTEXITCODE). ���� ��ġ �ʿ�: winget install arndawg.tmux-windows" -ForegroundColor Yellow
        }
    } else {
        Write-Host "  [WARN] winget ����. tmux ���� ��ġ: https://github.com/arndawg/tmux-windows/releases" -ForegroundColor Yellow
    }
}

# API key Ȯ��
if (-not $env:MINIMAX_API_KEY) {
    Write-Error-Step "MINIMAX_API_KEY ȯ�溯�� �̼���. README.md 'API key' �� ����."
    exit 1
}
Write-Step "  MINIMAX_API_KEY: set (length $($env:MINIMAX_API_KEY.Length))"

# OpenCode bash tool default timeout (2026-09-20 added)
# Prevents infinite hang on long-running commands while still allowing genuine long jobs.
# See .opencode/research/hang-issue/SYNTHESIS.md for root cause analysis.
# 2 hours (7200000 ms) covers: LLM training, large downloads, full builds, migrations.
# Model-specified timeout still wins (issue #25913); the bash-hang-prevention.md rule tells model when to specify.
Write-Step "Setting OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS=7200000 (2 hours) for bash hang protection"
$existingTimeout = [Environment]::GetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS", "User")
if ($existingTimeout -ne "7200000") {
    [Environment]::SetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS", "7200000", "User")
    Write-Step "  [OK] environment variable set (was: '$existingTimeout')"
} else {
    Write-Step "  [SKIP] environment variable already set to 7200000"
}

# Background subagents (2026-11-02 added)
# Required for run_in_background=true on the built-in task tool.
Write-Step "Setting OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true for background subagents"
$existingBg = [Environment]::GetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS", "User")
if ($existingBg -ne "true") {
    [Environment]::SetEnvironmentVariable("OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS", "true", "User")
    Write-Step "  [OK] environment variable set (was: '$existingBg')"
} else {
    Write-Step "  [SKIP] environment variable already set to true"
}

# 2단계: oh-my-openagent disk install (幂등). PowerShell 5.1에서 bunx는 ANSI escape
# 출력으로 NativeCommandError 를 던지는 현 회피. npm install -g 로 disk install 후
#     bunx oh-my-openagent install 로 plugin 등록/설정 동기화. 2가지 모두 already-installed
#     면 즉시 exit 0 (idempotent).
$expectedVersion = "5.1.10"
$globalPkgPath = Join-Path $env:USERPROFILE ".config\opencode\node_modules\oh-my-openagent\package.json"
$globalInstalledVersion = $null
if (Test-Path $globalPkgPath) {
    try {
        $pkgJson = Get-Content $globalPkgPath -Raw | ConvertFrom-Json
        $globalInstalledVersion = $pkgJson.version
    } catch { }
}
if ($globalInstalledVersion -eq $expectedVersion -and -not $env:OPENCODE_FORCE_REINSTALL) {
    Write-Step "  [SKIP] disk install already at $expectedVersion (OPENCODE_FORCE_REINSTALL=1 로 강제 재설치)"
} elseif (-not $SkipInstall) {
    Write-Step "oh-my-openagent@$expectedVersion disk install 시작 (TUI 비활성, MiniMax-only)"
    $env:OMO_DISABLE_POSTHOG = "1"
    $env:OMO_SEND_ANONYMOUS_TELEMETRY = "0"
    $env:FORCE_NO_COLOR = "1"
    $env:NO_COLOR = "1"
    $env:CI = "1"
    Invoke-Native { npm install -g "oh-my-openagent@$expectedVersion" 2>&1 } | Out-Null
    $npmExit = $LASTEXITCODE
    if ($npmExit -ne 0) {
        Write-Error-Step "npm install 실패 (exit=$npmExit). log: $Script:LogFile"
        exit $npmExit
    }
    Write-Step "  disk install 완료: oh-my-openagent@$expectedVersion"
} else {
    Write-Step "  [SKIP] -SkipInstall 플래그"
}

# 3단계: doctor 검증 (PowerShell ANSI 회피: cmd /c + 로그 파일 redirect)
# Start-Process -Wait -RedirectStandardOutput/-Error 로 Subprocess 분리.
# NativeCommandError 출력도 자동으로 잡소음으로 처리.
Write-Step "oh-my-openagent doctor 검증"
$doctorLog = Join-Path $env:TEMP "omO-doctor-$(Get-Date -Format 'yyyyMMdd-HHmmss').log"
$env:FORCE_NO_COLOR = "1"; $env:NO_COLOR = "1"; $env:CI = "1"
$doctorArgs = "oh-my-openagent doctor"
Start-Process -FilePath "bunx.cmd" -ArgumentList $doctorArgs -NoNewWindow -Wait -RedirectStandardOutput $doctorLog -RedirectStandardError "$doctorLog.err"
$doctorExit = $LASTEXITCODE
if (Test-Path "$doctorLog.err") {
    Add-Content -Path $doctorLog -Value "---STDERR---" -ErrorAction SilentlyContinue
    Get-Content "$doctorLog.err" -ErrorAction SilentlyContinue | Add-Content -Path $doctorLog -ErrorAction SilentlyContinue
    Remove-Item "$doctorLog.err" -ErrorAction SilentlyContinue
}
if ($doctorExit -ne 0) {
    Write-Error-Step "doctor 실패 (exit=$doctorExit). log: $doctorLog"
    exit $doctorExit
}
Write-Step "  doctor OK"

# ���� 4. ������Ʈ ���� Ȯ�� ����������������������������������������������������������������������������������������
Write-Step "������Ʈ ���� ����"

$repoRoot = Split-Path -Parent $PSScriptRoot
$pluginEntry = $null

# ������Ʈ opencode.jsonc Ȯ��
$projectConfig = Join-Path $repoRoot "opencode.jsonc"
if (Test-Path $projectConfig) {
    $cfg = Get-Content $projectConfig -Raw
    if ($cfg -match '"oh-my-openagent(@5\.[0-9]+\.[0-9]+)?"') {
        Write-Step "  [OK] opencode.jsonc plugin ��� Ȯ��"
    } else {
        Write-Host "  [WARN] opencode.jsonc�� 'oh-my-openagent' plugin �̵��" -ForegroundColor Yellow
    }
} else {
    Write-Host "  [WARN] opencode.jsonc ����" -ForegroundColor Yellow
}

# ������Ʈ .omo/omo.jsonc Ȯ��
$projectOmo = Join-Path $repoRoot ".omo/omo.jsonc"
if (Test-Path $projectOmo) {
    Write-Step "  [OK] .omo/omo.jsonc ���� (agent override �����)"

    # Opt-in features ���� (2026-09-01 �߰�)
    $omoContent = Get-Content $projectOmo -Raw
    $optInChecks = @(
        @{ name = "team_mode"; pattern = '"team_mode"\s*:\s*\{'; required = $true },
        @{ name = "hashline_edit"; pattern = '"hashline_edit"\s*:\s*true'; required = $true },
        @{ name = "comment_checker"; pattern = '"comment_checker"\s*:'; required = $true },
        @{ name = "tmux_visualization"; pattern = '"tmux_visualization"\s*:\s*true'; required = $true },
        @{ name = "telemetry:false"; pattern = '"telemetry"\s*:\s*false'; required = $true },
        @{ name = "rules/ ���丮"; pattern = '.omo/rules/'; required = $false }  # informational
    )
    foreach ($check in $optInChecks) {
        if ($omoContent -match $check.pattern) {
            Write-Host "    [OK] $($check.name)" -ForegroundColor Green
        } elseif ($check.required) {
            Write-Host "    [WARN] $($check.name) �̼��� ? ����� ���� ��û feature" -ForegroundColor Yellow
        }
    }
} else {
    Write-Host "  [WARN] .omo/omo.jsonc ���� ? agent default chain (Anthropic-first) �����" -ForegroundColor Yellow
}

# Option T5 project hooks were removed 2026-11-10.
# .opencode/hooks-t5/ and .claude/settings.json.template no longer exist, so there is
# nothing to deploy here. mnm hooks still reach OpenCode through ~/.claude/settings.json
# via omO's claude_code.hooks bridge.

Write-Step "완료. OpenCode 를 재시작하면 omO 설정이 활성화됩니다."
exit 0
