# tests/verifier-loop-v3/test-c2-c3-contract.ps1
# ============================================================
# C2/C3 contract test (offline, read-only).
#
# C2: the lead must keep every v3 controller rule AND the upstream
#     decision/answer rules that were missing from the 130-line prototype.
#     The final text hook must be one parseable VTL_FINAL JSON line.
# C3: the skill must name the file owner, and the installer must pin a ref
#     and block silent overwrites of newer/foreign files.
#
# Exit: 0 all pass, 1 failure. No file is written.
# ============================================================

[CmdletBinding()]
param()

$ErrorActionPreference = "Stop"
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

$LeadPath      = Join-Path $RepoRoot ".opencode\agents\Verifier-Team-Lead.md"
$SkillPath     = Join-Path $RepoRoot ".opencode\skills\verifier-team-loop\SKILL.md"
$InstallerPath = Join-Path $RepoRoot "scripts\install-verifier-team-loop.ps1"
$DocsPath      = Join-Path $RepoRoot "docs\11-verifier-team-loop.md"

$script:Total = 0
$script:Fail  = 0

function Test-Case {
    param([string]$Name, [bool]$Ok, [string]$Detail = "")
    $script:Total++
    if ($Ok) {
        Write-Host "  PASS $Name" -ForegroundColor Green
    } else {
        $script:Fail++
        Write-Host "  FAIL $Name $Detail" -ForegroundColor Red
    }
}

function Read-Text {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8)
}

function Has {
    param([string]$Text, [string]$Needle)
    if ($null -eq $Text) { return $false }
    return $Text.Contains($Needle)
}

function Has-All {
    param([string]$Text, [string[]]$Needles)
    foreach ($n in $Needles) {
        if (-not (Has $Text $n)) { return $false }
    }
    return $true
}

function Count-Of {
    param([string]$Text, [string]$Needle)
    if ($null -eq $Text -or [string]::IsNullOrEmpty($Needle)) { return 0 }
    return ([regex]::Matches($Text, [regex]::Escape($Needle))).Count
}

Write-Host "[c2-c3] repo: $RepoRoot" -ForegroundColor Cyan
Write-Host "[c2-c3] C2 lead/skill contract" -ForegroundColor Cyan

$lead = Read-Text $LeadPath
Test-Case "lead file exists" (Test-Path -LiteralPath $LeadPath) $LeadPath
if ($null -eq $lead) {
    Write-Host "[c2-c3] FAIL: lead missing; cannot continue" -ForegroundColor Red
    exit 1
}

# --- v3 behavior that must never be lost ---
Test-Case "lead: primary and no write tools" ((Has $lead "mode: primary") -and (Has $lead "edit: false") -and (Has $lead "write: false")) ""
Test-Case "lead: controller ownership stated" (Has $lead "verifier-loop-controller") ""
Test-Case "lead: controller-unavailable stop rule" (Has $lead.ToLower() "controller unavailable; completion cannot be claimed") ""
Test-Case "lead: v3 loop tools named" (Has-All $lead @(
    "verifier_loop_open", "verifier_loop_status", "verifier_loop_next",
    "verifier_loop_begin_dispatch", "verifier_loop_wait", "verifier_loop_report",
    "verifier_loop_record_verdict", "verifier_loop_stop"
)) ""
Test-Case "lead: zero needs explicit authorization and reason" ((Has $lead "zero_authorized") -and (Has $lead "zero_reason")) ""
Test-Case "lead: report gate fields kept" (Has-All $lead @("can_report", "complete", "applied")) ""
Test-Case "lead: fable-method + foreground dispatch" ((Has $lead 'load_skills: ["fable-method"]') -and (Has $lead "run_in_background: false")) ""
Test-Case "lead: quick category for a simple unit" (Has $lead 'category: "quick"') ""
Test-Case "lead: FIX line preserved" (Has $lead "FIX: Cx previous verdict FAIL") ""
Test-Case "lead: work barrier kept" (Has $lead "Work barrier") ""
Test-Case "lead: user-only stop kept" ((Has $lead "USER_STOP") -and (Has $lead "VTL_USER_STOP")) ""
Test-Case "lead: no Parallel-Sisyphus / ps_*" ((Has $lead "No Parallel-Sisyphus") -and (Has $lead "ps_*")) ""

# --- upstream rules that the 130-line prototype dropped ---
Test-Case "lead: instruction precedence merged" (Has $lead "Instruction precedence") ""
Test-Case "lead: decision gates 1-7 merged" (Has-All $lead @(
    "Gate 1", "Gate 2", "Gate 3", "Gate 4", "Gate 5", "Gate 6", "Gate 7"
)) ""
Test-Case "lead: PURPOSE / PAIN / DEFERRED merged" (Has-All $lead @("PURPOSE:", "PAIN:", "DEFERRED:")) ""
Test-Case "lead: review verbs merged" (Has-All $lead @("KEEP", "MODIFY", "DELETE")) ""
Test-Case "lead: DECISION / COST / NEXT merged" (Has-All $lead @("DECISION:", "COST:", "NEXT:")) ""
Test-Case "lead: STE100 answer style merged" ((Has $lead "ASD-STE100") -and (Has $lead "Easy Korean")) ""
Test-Case "lead: derivation + assumption label merged" ((Has $lead "Deriving conditions") -and (Has $lead "(assumption)")) ""
Test-Case "lead: failure modes + pre-send checklist merged" ((Has $lead "Failure modes to avoid") -and (Has $lead "Pre-send checklist")) ""
Test-Case "lead: stale fanout_ok removed" (-not (Has $lead "fanout_ok")) ""

# --- structured, testable final text hook ---
Test-Case "hook: section present" (Has $lead "## Final text hook") ""
Test-Case "hook: marker and fixed keys present" (Has-All $lead @(
    "VTL_FINAL:", '"v":1', '"run_id"', '"can_report"', '"complete"',
    '"terminal"', '"all_pass"', '"applied"', '"phase"', '"conditions"',
    '"checklist"'
)) ""
Test-Case "hook: exactly-once and valid JSON stated" ((Has $lead "exactly one line") -and (Has $lead "valid JSON") -and (Has $lead "exactly once")) ""
Test-Case "hook: verdict enum stated" ((Has $lead "PASS") -and (Has $lead "FAIL") -and (Has $lead "BLOCKED")) ""
Test-Case "hook: complete=false maps to not done/blocked" ((Has $lead "not done") -and (Has $lead "blocked")) ""
Test-Case "hook: done also requires applied or zero conditions" (Has $lead '(`applied` is true or `conditions` is empty)') ""

# Parse the template after replacing placeholders with sample values.
$templateLine = $null
foreach ($line in ($lead -split "`n")) {
    if ($line.TrimStart().StartsWith("VTL_FINAL:")) { $templateLine = $line.Trim(); break }
}
Test-Case "hook: template line found" ($null -ne $templateLine) ""

$hookOk = $false
$hookDetail = "no template"
if ($null -ne $templateLine) {
    try {
        $json = $templateLine.Substring("VTL_FINAL:".Length).Trim()
        $json = $json -replace '"<report\.run_id>"', '"vtl-selftest"'
        $json = $json -replace '"<report\.phase>"', '"done"'
        $json = $json -replace '"<path>"', '"verify-01.md"'
        $json = $json -replace '<report\.can_report>', 'true'
        $json = $json -replace '<report\.complete>', 'true'
        $json = $json -replace '<report\.terminal>', 'true'
        $json = $json -replace '<report\.all_pass>', 'true'
        $json = $json -replace '<report\.applied>', 'true'
        $obj = $json | ConvertFrom-Json
        $keys = @($obj.PSObject.Properties.Name)
        $expected = @("v", "run_id", "can_report", "complete", "terminal", "all_pass", "applied", "phase", "conditions")
        $keysOk = (($keys | Sort-Object) -join ",") -eq (($expected | Sort-Object) -join ",")
        $hookOk = ($obj.v -eq 1) -and $keysOk -and (@($obj.conditions).Count -eq 1) -and
                  ($obj.conditions[0].id -eq "C1") -and ($obj.conditions[0].verdict -eq "PASS") -and
                  ($obj.conditions[0].checklist -eq "verify-01.md") -and ($obj.can_report -eq $true) -and
                  ($obj.complete -eq $true) -and ($obj.applied -eq $true) -and ($obj.phase -eq "done")
        if (-not $hookOk) { $hookDetail = "keys=$($keys -join ',')" }
    } catch {
        $hookDetail = $_.Exception.Message
    }
}
Test-Case "hook: template parses to the fixed key set" $hookOk $hookDetail

# --- track (b) Verifier-Sisyphus response contract ---
Write-Host "[c2-c3] track (b) Verifier-Sisyphus contract" -ForegroundColor Cyan
$SisPath = Join-Path $RepoRoot ".opencode\agents\Verifier-Sisyphus.md"
$sis = Read-Text $SisPath
Test-Case "sisyphus: file exists" (Test-Path -LiteralPath $SisPath) $SisPath
Test-Case "sisyphus: response-contract section" (Has $sis "## 0.") ""
Test-Case "sisyphus: gates 1-7 present" (Has-All $sis @(
    "Gate 1", "Gate 2", "Gate 3", "Gate 4", "Gate 5", "Gate 6", "Gate 7"
)) ""
Test-Case "sisyphus: engine cap policy (no 5-condition cap)" (Has $sis "does not use the 5-condition cap") ""
Test-Case "sisyphus: final text hook section" (Has $sis "## 6. Final text hook") ""
Test-Case "sisyphus: VTL_FINAL fixed keys present" (Has-All $sis @(
    "VTL_FINAL:", '"v":1', '"run_id"', '"can_report"', '"complete"',
    '"terminal"', '"all_pass"', '"applied"', '"phase"', '"conditions"',
    '"checklist"'
)) ""
Test-Case "sisyphus: hook exactly-once and valid JSON" ((Has $sis "exactly one line") -and (Has $sis "valid JSON") -and (Has $sis "exactly once")) ""
Test-Case "sisyphus: hook value source is vs_view report" ((Has $sis "vs_view") -and (Has $sis "report")) ""
Test-Case "sisyphus: answer style STE-100 merged" ((Has $sis "ASD-STE100") -and (Has $sis "## 7.")) ""
Test-Case "sisyphus: pre-send checklist section" (Has $sis "## 8. Pre-send checklist") ""
Test-Case "sisyphus: pre-send has 11 items" ((Count-Of $sis "- [ ]") -ge 11) ("count=" + (Count-Of $sis "- [ ]"))

# Parse the track (b) VTL_FINAL template to the fixed key set.
$sisTemplateMatch = [regex]::Match($sis, '(?m)^[ \t]*VTL_FINAL:[ \t]*(\{.*\})[ \t]*$')
Test-Case "sisyphus: VTL_FINAL template line found" ($sisTemplateMatch.Success) ""

$sisHookOk = $false
$sisHookDetail = "no template"
if ($sisTemplateMatch.Success) {
    try {
        $json = $sisTemplateMatch.Groups[1].Value
        $json = $json -replace '"<report\.run_id>"', '"vtl-selftest"'
        $json = $json -replace '"<report\.phase>"', '"done"'
        $json = $json -replace '"<path>"', '"verify-01.md"'
        $json = $json -replace '<report\.can_report>', 'true'
        $json = $json -replace '<report\.complete>', 'true'
        $json = $json -replace '<report\.terminal>', 'true'
        $json = $json -replace '<report\.all_pass>', 'true'
        $json = $json -replace '<report\.applied>', 'true'
        $obj = $json | ConvertFrom-Json
        $keys = @($obj.PSObject.Properties.Name)
        $expected = @("v", "run_id", "can_report", "complete", "terminal", "all_pass", "applied", "phase", "conditions")
        $keysOk = (($keys | Sort-Object) -join ",") -eq (($expected | Sort-Object) -join ",")
        $sisHookOk = ($obj.v -eq 1) -and $keysOk -and (@($obj.conditions).Count -eq 1) -and
                     ($obj.conditions[0].id -eq "C1") -and ($obj.conditions[0].verdict -eq "PASS") -and
                     ($obj.conditions[0].checklist -eq "verify-01.md") -and ($obj.can_report -eq $true) -and
                     ($obj.terminal -eq $true) -and ($obj.all_pass -eq $true) -and
                     ($obj.complete -eq $true) -and ($obj.applied -eq $true) -and ($obj.phase -eq "done")
        if (-not $sisHookOk) { $sisHookDetail = "keys=$($keys -join ',')" }
    } catch {
        $sisHookDetail = $_.Exception.Message
    }
}
Test-Case "sisyphus: VTL_FINAL template parses to the fixed key set" $sisHookOk $sisHookDetail

Write-Host "[c2-c3] C3 skill ownership" -ForegroundColor Cyan
$skill = Read-Text $SkillPath
Test-Case "skill file exists" (Test-Path -LiteralPath $SkillPath) $SkillPath
Test-Case "skill: ownership section" (Has $skill "## File ownership (single source of truth)") ""
Test-Case "skill: four OWNER=repo lines" ((Count-Of $skill "OWNER=repo") -eq 4) ("count=" + (Count-Of $skill "OWNER=repo"))
Test-Case "skill: upstream baseline line" (Has $skill "OWNER=baseline") ""
Test-Case "skill: canonical deployer named" (Has $skill "scripts/sync-global-config.ps1") ""
Test-Case "skill: installer guard described" ((Has $skill "install-verifier-team-loop.ps1") -and (Has $skill "-IncludeRepoOwned") -and (Has $skill "-Force")) ""
Test-Case "skill: blocked overwrite described" ((Has $skill "foreign") -and (Has $skill "newer")) ""
Test-Case "skill: final hook referenced" (Has $skill "VTL_FINAL") ""
Test-Case "skill: report gate kept" (Has $skill "verifier_loop_report") ""

Write-Host "[c2-c3] C3 installer policy" -ForegroundColor Cyan
$inst = Read-Text $InstallerPath
Test-Case "installer file exists" (Test-Path -LiteralPath $InstallerPath) $InstallerPath

$refMatch = [regex]::Match($inst, '\[string\]\$Ref = "([0-9a-fA-F]{40})"')
Test-Case "installer: default Ref is a full 40-hex SHA" $refMatch.Success "no match"
$pinMatch = [regex]::Match($inst, "\`$PinnedRef = '([0-9a-fA-F]{40})'")
Test-Case "installer: documented pin is 40-hex" $pinMatch.Success "no match"
if ($refMatch.Success -and $pinMatch.Success) {
    Test-Case "installer: default Ref equals documented pin" ($refMatch.Groups[1].Value -eq $pinMatch.Groups[1].Value) "Ref/pin mismatch"
}

Test-Case "installer: HEAD pin verification present" ((Has $inst 'rev-parse HEAD') -and (Has $inst 'rev-parse "$Ref^{commit}"')) ""
Test-Case "installer: overwrite decisions implemented" (Has-All $inst @(
    "Get-OverwriteDecision", "SKIP_IDENTICAL", "UPDATE_MANAGED",
    "BLOCKED_FOREIGN", "BLOCKED_NEWER"
)) ""
Test-Case "installer: repo-owned skipped by default" (Has-All $inst @("Get-DeployScope", "repo-owned; canonical deployer is scripts/sync-global-config.ps1")) ""
Test-Case "installer: explicit opt-ins exist" ((Has $inst "[switch]`$IncludeRepoOwned") -and (Has $inst "[switch]`$Force") -and (Has $inst "[switch]`$AllowFloatingRef")) ""
Test-Case "installer: blocked copy exits 3" ((Has $inst "exit 3") -and (Has $inst "BLOCKED_")) ""
Test-Case "installer: manifest path recorded" (Has $inst ".verifier-team-loop-install.json") ""
Test-Case "installer: repo-owned source is the repo, not upstream" ((Has $inst 'function Get-SourceRoot') -and (Has $inst 'if ($Owner -eq ''repo'') { return $RepoRoot }')) ""
Test-Case "installer: manifest records source_root" (Has $inst "source_root = ") ""

# Run the installer's offline self-test in a child process.
$selfOut = @()
$selfExit = 1
try {
    $selfOut = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $InstallerPath -SelfTest 2>&1 | ForEach-Object { "$_" }
    $selfExit = $LASTEXITCODE
} catch {
    $selfOut = @("$($_.Exception.Message)")
}
$selfText = ($selfOut -join "`n")
$selfPassCount = ([regex]::Matches($selfText, "(?m)^\s*PASS ")).Count
Test-Case "installer: -SelfTest exits 0" ($selfExit -eq 0) "exit=$selfExit"
Test-Case "installer: -SelfTest reports PASS" ((Has $selfText "SELFTEST PASS") -and ($selfPassCount -ge 20)) "passes=$selfPassCount exit=$selfExit"

Write-Host "[c2-c3] docs/11 alignment" -ForegroundColor Cyan
$docs = Read-Text $DocsPath
Test-Case "docs: ownership section" (Has $docs "single source of truth") ""
Test-Case "docs: four OWNER=repo lines" ((Count-Of $docs "OWNER=repo") -eq 4) ("count=" + (Count-Of $docs "OWNER=repo"))
Test-Case "docs: baseline owner line" (Has $docs "OWNER=baseline") ""
Test-Case "docs: installer guard documented" ((Has $docs "-SelfTest") -and (Has $docs "-IncludeRepoOwned") -and (Has $docs "BLOCKED_NEWER")) ""
Test-Case "docs: install -> sync -> verify order" (Has $docs "install -> sync -> verify") ""
Test-Case "docs: 374/130 interpretation recorded" ((Has $docs "374/130") -and (Has $docs "APPLY-REPORT.md:13")) ""

Write-Host ""
if ($script:Fail -gt 0) {
    Write-Host "[c2-c3] FAIL $($script:Fail)/$($script:Total)" -ForegroundColor Red
    exit 1
}
Write-Host "[c2-c3] PASS $($script:Total)/$($script:Total)" -ForegroundColor Green
exit 0
