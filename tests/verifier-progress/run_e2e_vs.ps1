# tests/verifier-progress/run_e2e_vs.ps1
#
# Real Verifier-Sisyphus (V-S) E2E for the shared verifier-progress contract.
#
# What it proves:
#   - the Verifier-Sisyphus lead writes its [Cx]/[Wx] todowrite progress BEFORE
#     it starts the engine (which creates the first child work session)
#   - session_order.py accepts the DB for the vs track
#
# Write scope: .opencode/state/e2e-vs-<timestamp>/ (created here). The worker
# writes a.txt / b.txt there; this script writes evidence/ under the same scope.
#
# HANG FIX (background-launcher pattern):
#   `opencode run` inherits the tool's stdout pipe and never exits cleanly.
#   So the child is started with Start-Process (stdin = an empty file, which is
#   the PS 5.1 equivalent of NUL: RedirectStandardInput rejects the NUL device;
#   stdout/stderr to files, -NoNewWindow) and Wait-Process with a hard timeout.
#   On timeout we Stop-Process and taskkill /T to kill the whole child tree.
#   Nothing holds our stdout open.
#
# Usage:
#   .\tests\verifier-progress\run_e2e_vs.ps1
#   .\tests\verifier-progress\run_e2e_vs.ps1 -TimeoutSec 300
#
# The run command is fixed by the E2E spec and is executed from the repo root so
# the project config (.opencode/) loads. ASCII only (English .ps1, no BOM needed).

[CmdletBinding()]
param(
    [int]$TimeoutSec = 300,
    [string]$SessionOrder = ""
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $SessionOrder) { $SessionOrder = Join-Path $PSScriptRoot "session_order.py" }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step {
    param([string]$Message, [string]$Color = "Cyan")
    Write-Host "[vs-e2e] $Message" -ForegroundColor $Color
}

function Find-Python {
    foreach ($name in @("python", "py")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    return $null
}

function Get-Tail {
    param([string]$Path, [int]$Count = 50)
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    $lines = @(Get-Content -LiteralPath $Path -Encoding UTF8 -ErrorAction SilentlyContinue)
    if ($lines.Count -eq 0) { return @() }
    if ($lines.Count -le $Count) { return $lines }
    return @($lines[($lines.Count - $Count)..($lines.Count - 1)])
}

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$ScopeRel = ".opencode/state/e2e-vs-$stamp"
$ScopeAbs = Join-Path $RepoRoot ($ScopeRel -replace '/', '\')
New-Item -ItemType Directory -Path $ScopeAbs -Force | Out-Null

# Evidence dir is the timestamped scope dir itself (per E2E spec).
$EvidenceDir = $ScopeAbs

$prompt = "TASK: Create two files under $ScopeRel/ named a.txt and b.txt with the fixed text. COND: a.txt exists with the fixed text. COND: b.txt exists with the fixed text."
$commandText = 'opencode run --auto --agent Verifier-Sisyphus "<prompt>"'

$result = [ordered]@{
    ok             = $false
    session_id     = $null
    session_source = $null
    checker_exit   = $null
    timed_out      = $false
    process_state  = $null
    pid            = $null
    exit_code      = $null
    scope          = $ScopeRel
    evidence       = $EvidenceDir
    prompt         = $prompt
    command        = $commandText
    stdout         = $null
    stderr         = $null
    stdin          = $null
    stdout_bytes   = $null
    stderr_bytes   = $null
    stdout_tail_file = $null
    stderr_tail_file = $null
    checker_out    = $null
    started_at     = (Get-Date).ToString("o")
    finished_at    = $null
    error          = $null
}

$stdoutPath = Join-Path $EvidenceDir "stdout.txt"
$stderrPath = Join-Path $EvidenceDir "stderr.txt"
$checkerPath = Join-Path $EvidenceDir "session_order.txt"
$stdinPath = Join-Path $EvidenceDir "stdin.empty"
$stdoutTailPath = Join-Path $EvidenceDir "stdout.tail.txt"
$stderrTailPath = Join-Path $EvidenceDir "stderr.tail.txt"
$result.stdout = $stdoutPath
$result.stderr = $stderrPath
$result.checker_out = $checkerPath
$result.stdin = $stdinPath
$result.stdout_tail_file = $stdoutTailPath
$result.stderr_tail_file = $stderrTailPath

[System.IO.File]::WriteAllText((Join-Path $EvidenceDir "prompt.txt"), $prompt, $Utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $EvidenceDir "command.txt"), $commandText, $Utf8NoBom)
# Empty stdin file: immediate EOF for the child (PS 5.1 cannot redirect from NUL).
[System.IO.File]::WriteAllBytes($stdinPath, (New-Object byte[] 0))

# Inline DB helper: the newest TOP-LEVEL Verifier-Sisyphus session whose
# directory == repo root and whose created time is after the start time.
# The agent + parent_id IS NULL filters matter: the repo can host unrelated
# concurrent sessions, and only our `opencode run --agent Verifier-Sisyphus`
# creates a parentless Verifier-Sisyphus row.
$dbHelper = Join-Path $EvidenceDir "find_session.py"
$dbHelperCode = @'
import sqlite3
import sys

db, cwd, since = sys.argv[1], sys.argv[2], int(sys.argv[3])
uri = "file:" + db.replace("\\", "/") + "?mode=ro"
conn = sqlite3.connect(uri, uri=True, timeout=30.0)
want = cwd.replace("\\", "/").rstrip("/").lower()
try:
    rows = conn.execute(
        "select id, directory from session where time_created >= ? "
        "and agent = 'Verifier-Sisyphus' and parent_id is null "
        "order by time_created desc limit 200",
        (since,),
    ).fetchall()
finally:
    conn.close()

for sid, directory in rows:
    d = (directory or "").replace("\\", "/").rstrip("/").lower()
    if d == want:
        print(sid)
        sys.exit(0)
sys.exit(3)
'@
[System.IO.File]::WriteAllText($dbHelper, $dbHelperCode, $Utf8NoBom)

try {
    $python = Find-Python
    if (-not $python) { throw "python not found on PATH" }
    if (-not (Test-Path -LiteralPath $SessionOrder)) { throw "session_order.py not found at $SessionOrder" }

    $oc = Get-Command opencode -ErrorAction SilentlyContinue
    if (-not $oc) { throw "opencode not found on PATH" }
    $result.opencode = $oc.Source

    $dbPath = Join-Path $env:USERPROFILE ".local\share\opencode\opencode.db"
    if (-not (Test-Path -LiteralPath $dbPath)) { throw "OpenCode DB not found at $dbPath" }

    $startMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    Write-Step "Scope: $ScopeRel"
    Write-Step "Running Verifier-Sisyphus E2E (timeout ${TimeoutSec}s)..." "Yellow"

    $argList = @("run", "--auto", "--agent", "Verifier-Sisyphus", $prompt)
    $p = Start-Process -FilePath "opencode" `
        -ArgumentList $argList `
        -WorkingDirectory $RepoRoot `
        -RedirectStandardInput $stdinPath `
        -RedirectStandardOutput $stdoutPath `
        -RedirectStandardError $stderrPath `
        -NoNewWindow -PassThru

    $result.pid = $p.Id
    Write-Step "Started opencode run pid=$($p.Id)"

    $p | Wait-Process -Timeout $TimeoutSec -ErrorAction SilentlyContinue

    $stillRunning = $false
    try { $stillRunning = -not $p.HasExited } catch { $stillRunning = $false }

    if ($stillRunning) {
        $result.timed_out = $true
        $result.process_state = "timed_out_killed"
        try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch {}
        try { & taskkill /T /F /PID $p.Id 2>$null | Out-Null } catch {}
        try { $p.WaitForExit(5000) | Out-Null } catch {}
        Write-Step "opencode run timed out after ${TimeoutSec}s; killed pid=$($p.Id) (tree)" "Red"
    } else {
        $result.process_state = "exited"
        try { $result.exit_code = $p.ExitCode } catch {}
        Write-Step "opencode run exited code=$($result.exit_code)"
    }

    if (Test-Path -LiteralPath $stdoutPath) {
        Write-Step "stdout ($((Get-Item -LiteralPath $stdoutPath).Length) bytes): $stdoutPath"
    }
    if (Test-Path -LiteralPath $stderrPath) {
        Write-Step "stderr ($((Get-Item -LiteralPath $stderrPath).Length) bytes): $stderrPath"
    }

    $outBytes = 0
    if (Test-Path -LiteralPath $stdoutPath) { $outBytes = (Get-Item -LiteralPath $stdoutPath).Length }
    $errBytes = 0
    if (Test-Path -LiteralPath $stderrPath) { $errBytes = (Get-Item -LiteralPath $stderrPath).Length }
    $result.stdout_bytes = $outBytes
    $result.stderr_bytes = $errBytes

    # Tails go to plain .tail.txt files, NEVER into result.json. PS 5.1
    # ConvertTo-Json can thrash for minutes on captured console strings.
    $ot = @(Get-Tail -Path $stdoutPath -Count 50)
    $et = @(Get-Tail -Path $stderrPath -Count 50)
    [System.IO.File]::WriteAllText($stdoutTailPath, ($ot -join "`r`n"), $Utf8NoBom)
    [System.IO.File]::WriteAllText($stderrTailPath, ($et -join "`r`n"), $Utf8NoBom)

    if ($result.timed_out) {
        Write-Step "Last 50 stdout lines:" "Red"
        $ot | ForEach-Object { Write-Host "  $_" }
        Write-Step "Last 50 stderr lines:" "Red"
        $et | ForEach-Object { Write-Host "  $_" }
    }

    # ---- resolve session id ----
    Write-Step "Resolving Verifier-Sisyphus session id..."
    $sid = $null
    $sidSource = $null

    # 1) Prefer an id printed by the run itself.
    $combined = ""
    if (Test-Path -LiteralPath $stdoutPath) { $combined += (Get-Content -LiteralPath $stdoutPath -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
    if (Test-Path -LiteralPath $stderrPath) { $combined += "`n" + (Get-Content -LiteralPath $stderrPath -Raw -Encoding UTF8 -ErrorAction SilentlyContinue) }
    $m = [regex]::Match($combined, "ses_[A-Za-z0-9]+")
    if ($m.Success) {
        $sid = $m.Value
        $sidSource = "stdout"
    }

    # 2) Else query the live DB: newest session for this cwd created after start.
    if (-not $sid) {
        $dbOut = & $python $dbHelper $dbPath $RepoRoot $startMs 2>&1
        if ($LASTEXITCODE -eq 0) {
            $candidate = ($dbOut | Out-String).Trim()
            if ($candidate) { $sid = $candidate; $sidSource = "db" }
        }
        if (-not $sid) {
            # 3) Last resort: the documented find-newest helper (agent-filtered).
            $fnOut = & $python $SessionOrder --find-newest --cwd $RepoRoot --since-ms $startMs --agent "Verifier-Sisyphus" 2>&1
            if ($LASTEXITCODE -eq 0) {
                $candidate = ($fnOut | Out-String).Trim()
                if ($candidate) { $sid = $candidate; $sidSource = "db-find-newest" }
            }
        }
    }

    if (-not $sid) {
        throw "could not resolve the new Verifier-Sisyphus session id (timed_out=$($result.timed_out))"
    }
    $result.session_id = $sid
    $result.session_source = $sidSource
    Write-Step "Session: $sid (source=$sidSource)" "Green"

    # ---- run the contract checker ----
    Write-Step "session_order.py $sid --track vs"
    $checkerLines = & $python $SessionOrder $sid --track vs
    $checkerExit = $LASTEXITCODE
    $checkerText = ($checkerLines | Out-String)
    [System.IO.File]::WriteAllText($checkerPath, $checkerText, $Utf8NoBom)
    $result.checker_exit = $checkerExit

    $result.ok = (-not $result.timed_out) -and ($checkerExit -eq 0)

    # Persist evidence BEFORE any further console output, so result.json
    # survives even if the host stalls after this point.
    $result.finished_at = (Get-Date).ToString("o")
    $json = $result | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText((Join-Path $EvidenceDir "result.json"), $json, $Utf8NoBom)

    Write-Host $checkerText
    if ($result.ok) {
        Write-Step "PASS: vs progress contract holds for $sid" "Green"
    } else {
        Write-Step "FAIL: checker exit $checkerExit (timed_out=$($result.timed_out))" "Red"
    }
}
catch {
    $result.error = $_.Exception.Message
    Write-Step "FAIL: $($result.error)" "Red"
}
finally {
    $result.finished_at = (Get-Date).ToString("o")
    $json = $result | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText((Join-Path $EvidenceDir "result.json"), $json, $Utf8NoBom)
    Write-Step "Evidence: $EvidenceDir"
}

# [Environment]::Exit terminates immediately (no runspace/host teardown), which
# avoids holding the tool's stdout pipe open after the work is done.
if ($result.ok) { [Environment]::Exit(0) } else { [Environment]::Exit(1) }
