# tests/verifier-progress/run_e2e_lead.ps1
#
# Real Verifier-Team-Lead E2E for the shared verifier-progress contract (C4).
#
# What it proves:
#   - the Lead creates [Cx]/[Wx] todowrite items BEFORE verifier_loop_begin_dispatch
#   - the final report matches the todo list
#   - session_order.py accepts the transcript for N conditions
#
# Isolation: a throwaway copy of this repo is created under %TEMP% and `opencode run`
# executes there, so the live .opencode/state/verifier-team-loop run is never touched.
#
# Usage:
#   .\tests\verifier-progress\run_e2e_lead.ps1                 # fresh run, 2 conditions
#   .\tests\verifier-progress\run_e2e_lead.ps1 -Conditions 2
#   .\tests\verifier-progress\run_e2e_lead.ps1 -TranscriptFile <path>   # analyze only
#   .\tests\verifier-progress\run_e2e_lead.ps1 -KeepTemp        # keep the temp project
#
# Session-order contract (shared with run_e2e_vs.ps1):
#   python session_order.py --mode lead|vs --transcript <jsonl> --conditions <N>
#   exit 0 = ordering + report checks passed.
#
# ASCII only on purpose (no BOM requirement for English .ps1 files).

[CmdletBinding()]
param(
    [int]$Conditions = 2,
    [string]$OutDir = "",
    [string]$TranscriptFile = "",
    [string]$SessionOrder = "",
    [int]$TimeoutSec = 1200,
    [switch]$KeepTemp
)

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $OutDir) {
    $OutDir = Join-Path $PSScriptRoot ("evidence\lead-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
}
New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
if (-not $SessionOrder) { $SessionOrder = Join-Path $PSScriptRoot "session_order.py" }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Write-Step {
    param([string]$Message, [string]$Color = "Cyan")
    Write-Host "[lead-e2e] $Message" -ForegroundColor $Color
}

function Save-Result {
    param([System.Collections.IDictionary]$Result)
    $json = $Result | ConvertTo-Json -Depth 8
    [System.IO.File]::WriteAllText((Join-Path $OutDir "result.json"), $json, $Utf8NoBom)
}

function Normalize-Jsonl {
    # `opencode run` output may be UTF-8 (Start-Process redirect) or UTF-16 (PowerShell capture).
    # .NET ReadAllText honors a BOM automatically; write UTF-8 without BOM for downstream tools.
    param([string]$Src, [string]$Dst)
    $text = [System.IO.File]::ReadAllText($Src)
    [System.IO.File]::WriteAllText($Dst, $text, $Utf8NoBom)
}

function Find-Python {
    foreach ($name in @("python", "py")) {
        $cmd = Get-Command $name -ErrorAction SilentlyContinue
        if ($cmd) { return $cmd.Source }
    }
    return $null
}

$result = [ordered]@{
    ok                 = $false
    conditions         = $Conditions
    out_dir            = $OutDir
    transcript         = $null
    ledger             = $null
    session_order_exit = $null
    error              = $null
    started_at         = (Get-Date).ToString("o")
}

$tempRoot = $null
try {
    if ($TranscriptFile) {
        if (-not (Test-Path -LiteralPath $TranscriptFile)) { throw "transcript not found: $TranscriptFile" }
        Write-Step "Analyze-only mode: $TranscriptFile"
        $transcript = Join-Path $OutDir "transcript.jsonl"
        Normalize-Jsonl -Src (Resolve-Path -LiteralPath $TranscriptFile).Path -Dst $transcript
        $result.transcript = $transcript
    } else {
        $tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("vtl-lead-e2e-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
        New-Item -ItemType Directory -Path $tempRoot -Force | Out-Null
        Write-Step "Temp project: $tempRoot"

        foreach ($rel in @("opencode.jsonc", "AGENTS.md")) {
            $src = Join-Path $RepoRoot $rel
            if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination (Join-Path $tempRoot $rel) -Force }
        }
        $dotDest = Join-Path $tempRoot ".opencode"
        New-Item -ItemType Directory -Path $dotDest -Force | Out-Null
        foreach ($sub in @("skills", "agents", "plugins", "instructions")) {
            $src = Join-Path $RepoRoot (".opencode\" + $sub)
            if (Test-Path -LiteralPath $src) { Copy-Item -LiteralPath $src -Destination $dotDest -Recurse -Force }
        }

        $promptLines = @(
            "Load the fable-method skill first with the skill tool (name fable-method). The task tool is blocked until it is loaded.",
            "Then load the verifier-progress skill and the verifier-team-loop skill, in that order.",
            "Follow the verifier-team-loop skill exactly.",
            "",
            "Before ANY dispatch, call todowrite with one [C1]..[Cn] item per condition (pending) and one [W1]..[Wm] item per work unit (owner + observable check).",
            "Update the same list before each dispatch and after each verifier_loop_wait.",
            "",
            "The work creates two files in the current directory:",
            "TASK: Create out1.txt containing exactly the word ALPHA and out2.txt containing exactly the word BETA."
        )
        for ($i = 1; $i -le $Conditions; $i++) {
            switch ($i) {
                1 { $promptLines += "COND: out1.txt exists and contains exactly ALPHA" }
                2 { $promptLines += "COND: out2.txt exists and contains exactly BETA" }
                default { $promptLines += ("COND: condition {0} holds for out1.txt/out2.txt exact content" -f $i) }
            }
        }
        $promptLines += ""
        $promptLines += "Do not stop until verifier_loop_report returns complete:true. Then print the final report table (one row per condition with its verdict)."
        $prompt = ($promptLines -join "`n")

        [System.IO.File]::WriteAllText((Join-Path $OutDir "prompt.txt"), $prompt, $Utf8NoBom)
        [System.IO.File]::WriteAllText((Join-Path $OutDir "command.txt"), "opencode run --agent Verifier-Team-Lead --auto --format json <prompt.txt>", $Utf8NoBom)

        $oc = Get-Command opencode -ErrorAction SilentlyContinue
        if (-not $oc) { throw "opencode not found on PATH" }

        $rawOut = Join-Path $OutDir "transcript.raw.jsonl"
        $rawErr = Join-Path $OutDir "stderr.txt"
        Write-Step "Running Verifier-Team-Lead E2E (timeout ${TimeoutSec}s)..." "Yellow"

        $job = Start-Process -FilePath $oc.Source `
            -ArgumentList @("run", "--agent", "Verifier-Team-Lead", "--auto", "--format", "json", "`"$($prompt -replace '"','\"')`"") `
            -WorkingDirectory $tempRoot `
            -RedirectStandardOutput $rawOut `
            -RedirectStandardError $rawErr `
            -NoNewWindow -PassThru
        $finished = $job | Wait-Process -Timeout $TimeoutSec -ErrorAction SilentlyContinue
        if ($null -eq $finished -and -not $job.HasExited) {
            try { $job.Kill() } catch {}
            throw "opencode run timed out after ${TimeoutSec}s"
        }

        $transcript = Join-Path $OutDir "transcript.jsonl"
        Normalize-Jsonl -Src $rawOut -Dst $transcript
        $result.transcript = $transcript

        $stateDir = Join-Path $tempRoot ".opencode\state\verifier-team-loop"
        if (Test-Path -LiteralPath (Join-Path $stateDir "current.json")) {
            $copyState = Join-Path $OutDir "run"
            New-Item -ItemType Directory -Path $copyState -Force | Out-Null
            $cur = Get-Content -LiteralPath (Join-Path $stateDir "current.json") -Raw | ConvertFrom-Json
            $runId = $cur.run_id
            $ledgerDir = Join-Path $stateDir $runId
            if (Test-Path -LiteralPath $ledgerDir) {
                Copy-Item -LiteralPath $ledgerDir -Destination (Join-Path $copyState $runId) -Recurse -Force
                $result.ledger = Join-Path (Join-Path $copyState $runId) "ledger.json"
            }
            Copy-Item -LiteralPath (Join-Path $stateDir "current.json") -Destination (Join-Path $copyState "current.json") -Force
        }
    }

    if (-not (Test-Path -LiteralPath $SessionOrder)) {
        throw "session_order.py not found at $SessionOrder"
    }
    $python = Find-Python
    if (-not $python) { throw "python not found on PATH" }

    $soOut = Join-Path $OutDir "session_order.txt"
    Write-Step "session_order.py --mode lead --conditions $Conditions" "Cyan"
    & $python $SessionOrder --mode lead --transcript $transcript --conditions $Conditions 2>&1 |
        Tee-Object -FilePath $soOut
    $soExit = $LASTEXITCODE
    $result.session_order_exit = $soExit
    if ($soExit -ne 0) { throw "session_order check failed (exit $soExit); see $soOut" }

    $result.ok = $true
    Write-Step "PASS: Lead progress contract holds for $Conditions conditions" "Green"
}
catch {
    $result.error = $_.Exception.Message
    Write-Step "FAIL: $($result.error)" "Red"
}
finally {
    $result.finished_at = (Get-Date).ToString("o")
    Save-Result -Result $result
    if ($tempRoot -and -not $KeepTemp -and (Test-Path -LiteralPath $tempRoot)) {
        try { Remove-Item -LiteralPath $tempRoot -Recurse -Force } catch {}
    }
    Write-Step "Evidence: $OutDir"
}

if ($result.ok) { exit 0 } else { exit 1 }
