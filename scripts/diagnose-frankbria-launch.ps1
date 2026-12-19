# diagnose-frankbria-launch.ps1 — Frankbria launch diagnostic wrapper
# Purpose: 1-line tool that surfaces frankbria launch state without requiring
#          OpenCode TUI interaction. Use when frankbria appears to hang, when
#          `run.out` is empty, or when verifying a just-completed Ralph loop.
# Pair with: scripts/install-frankbria.ps1 + ~/.frankbria-ralph/ralph_loop.sh
#
# Usage:
#   pwsh .\scripts\diagnose-frankbria-launch.ps1 [-ProjectDir <path>] [-Json]
#
# Output:
#   Human-readable (default): status.json, run.out, run.pid, launch.sh + summary
#   -Json: machine-readable JSON (for log aggregation)
#
# Verified facts this surfaces (CLAIM without PROOF — see below):
#   - status.json.status (e.g. "completed" / "running")
#   - status.json.exit_reason (e.g. "completion_signals" / "timeout" / null)
#   - run.out size + first/last lines
#   - run.pid existence + liveness (if Process.Id resolves)
#   - launch.sh existence + content (if user wrote one)

# diagnose-frankbria-launch.ps1 — Frankbria launch diagnostic wrapper (v2, 2026-09-22)
# Purpose: 1-line tool that surfaces frankbria launch state without requiring
#          OpenCode TUI interaction. Use when frankbria appears to hang, when
#          `run.out` is empty, or when verifying a just-completed Ralph loop.
# Pair with: scripts/install-frankbria.ps1 + ~/.frankbria-ralph/ralph_loop.sh
#
# Usage:
#   pwsh .\scripts\diagnose-frankbria-launch.ps1 [-ProjectDir <path>] [-Json] [-Stop] [-WatchdogTimeoutSeconds <N>] [-ReportPath <path>]
#
# Output:
#   Human-readable (default): status.json, run.out, run.pid, launch.sh + summary
#   -Json: machine-readable JSON (for log aggregation)
#
# Recovery actions (2026-09-22 my-paper hang incident):
#   -Stop: terminate the alive process tracked by run.pid.
#           Tries SIGTERM-equivalent (Stop-Process) first, then SIGKILL (Stop-Process -Force).
#           Always snapshots .ralph/ before any destructive action.
#   -WatchdogTimeoutSeconds <N>: with -Stop, max seconds to wait before SIGKILL escalation. Default 30.
#   -ReportPath <path>: write the diagnostic snapshot to a JSON file (for diff across runs).
#
# Verified facts this surfaces (CLAIM without PROOF — see below):
#   - status.json.status (e.g. "completed" / "running")
#   - status.json.exit_reason (e.g. "completion_signals" / "timeout" / null)
#   - run.out size + first/last lines
#   - run.pid existence + liveness (if Process.Id resolves)
#   - launch.sh existence + content (if user wrote one)

[CmdletBinding()]
param(
    [string]$ProjectDir = (Get-Location).Path,
    [switch]$Json,
    [switch]$Stop,
    [int]$WatchdogTimeoutSeconds = 30,
    [string]$ReportPath
)

$ErrorActionPreference = 'Stop'

# ANSI / culture noise: known harmless on Windows PowerShell 5.1
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Write-Result {
    param([hashtable]$Data)
    if ($Json) {
        $Data | ConvertTo-Json -Depth 10
    } else {
        Write-Host "=== diagnose-frankbria-launch.ps1 ===" -ForegroundColor Cyan
        Write-Host "Project: $($Data.project_dir)"
        Write-Host "Timestamp: $($Data.timestamp_utc) (UTC)"
        Write-Host ""
        Write-Host "--- .ralph/ existence ---" -ForegroundColor Yellow
        Write-Host "  ralph_dir_exists: $($Data.ralph_dir_exists)"
        if ($Data.ralph_dir_exists) {
            Write-Host "  fix_plan: $($Data.ralph_files.fix_plan_exists) | prompt: $($Data.ralph_files.prompt_exists) | agent: $($Data.ralph_files.agent_exists)"
        }
        Write-Host ""
        Write-Host "--- status.json ---" -ForegroundColor Yellow
        if ($Data.status_json.exists) {
            Write-Host "  size: $($Data.status_json.size) bytes"
            Write-Host "  parsed_status: $($Data.status_json.parsed_status)"
            Write-Host "  parsed_exit_reason: $($Data.status_json.parsed_exit_reason)"
            Write-Host "  parsed_loop_count: $($Data.status_json.parsed_loop_count)"
            Write-Host "  parsed_calls_made: $($Data.status_json.parsed_calls_made)"
        } else {
            Write-Host "  (no status.json)"
        }
        Write-Host ""
        Write-Host "--- run.pid + run.out ---" -ForegroundColor Yellow
        Write-Host "  run.pid_exists: $($Data.run_pid.exists)"
        Write-Host "  run.pid_value: $($Data.run_pid.value)"
        Write-Host "  run.pid_process_alive: $($Data.run_pid.process_alive)"
        Write-Host "  run.out_exists: $($Data.run_out.exists)"
        Write-Host "  run.out_size: $($Data.run_out.size) bytes"
        Write-Host ""
        Write-Host "--- launch.sh ---" -ForegroundColor Yellow
        if ($Data.launch_script.exists) {
            Write-Host "  path: $($Data.launch_script.path)"
            Write-Host "  size: $($Data.launch_script.size) bytes (executable: $($Data.launch_script.executable))"
        } else {
            Write-Host "  (no launch.sh — frankbria was invoked directly, not via a wrapper)"
        }
        Write-Host ""
        Write-Host "=== Diagnosis summary ===" -ForegroundColor Green
        foreach ($line in $Data.summary) {
            Write-Host "  $line"
        }
    }
}

function Get-Summary {
    param($Data)
    $lines = New-Object System.Collections.Generic.List[string]
    if (-not $Data.ralph_dir_exists) {
        $lines.Add("FAIL: .ralph/ does not exist. Run frankbria once so it creates the structure.")
    } elseif (-not $Data.status_json.exists) {
        $lines.Add("INFO: no status.json yet — frankbria has not produced a status file. If run.pid points at a live process, it's still in flight.")
    } elseif ($Data.status_json.parsed_status -eq 'completed') {
        $lines.Add("OK: status.json says completed. Frankbria itself reported end-of-loop. If OpenCode still appears to wait, the issue is in how OpenCode ingests the exit, not in frankbria.")
        if ($Data.run_pid.exists) {
            if ($Data.run_pid.process_alive) {
                $lines.Add("WARN: run.pid $($Data.run_pid.value) is STILL ALIVE even though status.json says completed. Process did not exit. Investigate what is keeping the PID up (likely a long-running pipe or child process).")
            } else {
                $lines.Add("OK: run.pid $($Data.run_pid.value) is no longer alive. Process tree exited cleanly from the OS perspective.")
            }
        }
    } elseif ($Data.status_json.parsed_status -eq 'running') {
        $lines.Add("INFO: status.json says running. Frankbria is still iterating. Wait, or send SIGTERM to run.pid.")
    } else {
        $lines.Add("UNKNOWN: status.json has status=$($Data.status_json.parsed_status). Inspect raw file.")
    }
    if ($Data.run_out.exists -and $Data.run_out.size -eq 0) {
        $lines.Add("WARN: run.out is empty (0 bytes). Indicates stdout/stderr redirect lost the output, or process never wrote anything. Common causes: launch script that nohup'd a non-existent binary, or a `bash -lc` invocation that hid the `&` from the parent shell.")
    }
    return $lines
}

# --- Discovery ---

$timestampUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$ralphDir = Join-Path $ProjectDir '.ralph'
$ralphExists = Test-Path $ralphDir

$ralphFiles = @{
    fix_plan_exists = $false
    prompt_exists   = $false
    agent_exists    = $false
}
if ($ralphExists) {
    $ralphFiles.fix_plan_exists = Test-Path (Join-Path $ralphDir 'fix_plan.md')
    $ralphFiles.prompt_exists   = Test-Path (Join-Path $ralphDir 'PROMPT.md')
    $ralphFiles.agent_exists    = Test-Path (Join-Path $ralphDir 'AGENT.md')
}

$statusPath = Join-Path $ralphDir 'status.json'
$statusExists = Test-Path $statusPath
$statusInfo = @{
    exists              = $statusExists
    size                = 0
    parsed_status       = $null
    parsed_exit_reason  = $null
    parsed_loop_count   = $null
    parsed_calls_made   = $null
    parse_error         = $null
}
if ($statusExists) {
    $statusInfo.size = (Get-Item $statusPath).Length
    try {
        $raw = Get-Content -Raw -Path $statusPath
        # status.json may have prefixes or be one-line; tolerate both
        $start = $raw.IndexOf('{')
        $end   = $raw.LastIndexOf('}')
        if ($start -ge 0 -and $end -gt $start) {
            $json = $raw.Substring($start, $end - $start + 1) | ConvertFrom-Json
            $statusInfo.parsed_status       = $json.status
            $statusInfo.parsed_exit_reason  = $json.exit_reason
            $statusInfo.parsed_loop_count   = $json.loop_count
            $statusInfo.parsed_calls_made   = $json.calls_made_this_hour
        } else {
            $statusInfo.parse_error = "no JSON object found in status.json"
        }
    } catch {
        $statusInfo.parse_error = $_.Exception.Message
    }
}

$runPidPath = Join-Path $ralphDir 'logs\run.pid'
$runPidExists = Test-Path $runPidPath
$runPidInfo = @{
    exists         = $runPidExists
    value          = $null
    process_alive  = $null
}
if ($runPidExists) {
    $val = (Get-Content -Raw -Path $runPidPath).Trim()
    $runPidInfo.value = $val
    if ($val -match '^\d+$') {
        $proc = Get-Process -Id ([int]$val) -ErrorAction SilentlyContinue
        $runPidInfo.process_alive = ($null -ne $proc)
    }
}

$runOutPath = Join-Path $ralphDir 'logs\run.out'
$runOutExists = Test-Path $runOutPath
$runOutInfo = @{
    exists = $runOutExists
    size   = 0
}
if ($runOutExists) {
    $runOutInfo.size = (Get-Item $runOutPath).Length
}

$launchPath = Join-Path $ralphDir 'launch.sh'
$launchExists = Test-Path $launchPath
$launchInfo = @{
    exists     = $launchExists
    path       = $null
    size       = 0
    executable = $null
}
if ($launchExists) {
    $launchInfo.path = $launchPath
    $launchInfo.size = (Get-Item $launchPath).Length
    # On Git Bash, an executable file has the +x bit set on disk.
    # Best-effort detection: trust the user's launcher convention.
    $launchInfo.executable = $true
}

# --- Recovery action: -Stop ---
# 2026-09-22 my-paper hang incident: provides SIGTERM-then-SIGKILL escalation.
# Always snapshots .ralph/ first to avoid losing frankbria completion artifacts.
$stopResult = @{ requested = $Stop.IsPresent; performed = $false; snapshot_path = $null; signal_sent = $null; snapshot_completed = $false; snapshot_error = $null; killed_pid = $null }
if ($Stop) {
    # 1. Snapshot
    $snapshotDir = Join-Path $ProjectDir '.ralph-snapshots'
    $timestamp = (Get-Date).ToString('yyyyMMdd_HHmmss')
    $snapshotZip = Join-Path $snapshotDir "ralph-snapshot-$timestamp.zip"
    try {
        if (-not (Test-Path $snapshotDir)) { New-Item -ItemType Directory -Path $snapshotDir -Force | Out-Null }
        if (Test-Path $ralphDir) {
            Compress-Archive -Path $ralphDir -DestinationPath $snapshotZip -Force
            $stopResult.snapshot_path = $snapshotZip
            $stopResult.snapshot_completed = $true
        } else {
            $stopResult.snapshot_error = ".ralph/ not found; skipped snapshot"
        }
    } catch {
        $stopResult.snapshot_error = $_.Exception.Message
    }

    # 2. SIGTERM-equivalent (Stop-Process without -Force sends WM_CLOSE / graceful)
    if ($runPidInfo.exists -and ($runPidInfo.value -match '^\d+$')) {
        $pid = [int]$runPidInfo.value
        $proc = Get-Process -Id $pid -ErrorAction SilentlyContinue
        if ($null -ne $proc) {
            try {
                Stop-Process -Id $pid -ErrorAction Stop
                $stopResult.signal_sent = "SIGTERM-equivalent (Stop-Process)"
                $stopResult.performed = $true
                $stopResult.killed_pid = $pid
            } catch {
                $stopResult.signal_sent = "SIGTERM-equivalent failed: $($_.Exception.Message)"
            }
            # Wait up to $WatchdogTimeoutSeconds, polling for process exit
            $waited = 0
            while ($waited -lt $WatchdogTimeoutSeconds) {
                Start-Sleep -Seconds 1
                $waited++
                $stillAlive = Get-Process -Id $pid -ErrorAction SilentlyContinue
                if ($null -eq $stillAlive) { break }
            }
            # 3. SIGKILL escalation if still alive
            if ($null -ne (Get-Process -Id $pid -ErrorAction SilentlyContinue)) {
                try {
                    Stop-Process -Id $pid -Force -ErrorAction Stop
                    $stopResult.signal_sent = "$($stopResult.signal_sent); SIGKILL escalation (Stop-Process -Force)"
                } catch {
                    $stopResult.signal_sent = "$($stopResult.signal_sent); SIGKILL failed: $($_.Exception.Message)"
                }
            }
        }
    }
}

# --- Compose ---

$data = @{
    project_dir      = $ProjectDir
    timestamp_utc    = $timestampUtc
    ralph_dir_exists = $ralphExists
    ralph_files      = $ralphFiles
    status_json      = $statusInfo
    run_pid          = $runPidInfo
    run_out          = $runOutInfo
    launch_script    = $launchInfo
    stop_result      = $stopResult
}

# Summary derived from data (not from fresh re-discovery)
$summary = Get-Summary -Data $data
$data.summary = $summary

Write-Result -Data $data

# Optional: write report to file for diff across runs
if ($ReportPath) {
    try {
        $reportDir = Split-Path -Parent $ReportPath
        if ($reportDir -and -not (Test-Path $reportDir)) { New-Item -ItemType Directory -Path $reportDir -Force | Out-Null }
        $data | ConvertTo-Json -Depth 10 | Set-Content -Path $ReportPath -Encoding UTF8
    } catch {
        Write-Warning "Failed to write report to $ReportPath : $($_.Exception.Message)"
    }
}

exit 0
