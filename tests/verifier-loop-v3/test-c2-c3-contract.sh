#!/usr/bin/env bash
# tests/verifier-loop-v3/test-c2-c3-contract.sh
# ============================================================
# C2/C3 contract test (offline, read-only). Ubuntu port of
# test-c2-c3-contract.ps1.
#
# C2: the lead must keep every v3 controller rule AND the upstream
#     decision/answer rules that were missing from the 130-line prototype.
#     The final text hook must be one parseable VTL_FINAL JSON line.
# C3: the skill must name the file owner, and the installer must pin a ref
#     and block silent overwrites of newer/foreign files.
#
# The installer policy checks target the Ubuntu port
# (scripts/install-verifier-team-loop.sh). The skill itself is repo-owned
# and still documents both variants.
#
# Exit: 0 all pass, 1 failure. No repository file is written. The only
# temporary state is the installer's own --self-test (offline, no writes).
# ============================================================

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

LEAD_PATH="$REPO_ROOT/.opencode/agents/Verifier-Team-Lead.md"
SIS_PATH="$REPO_ROOT/.opencode/agents/Verifier-Sisyphus.md"
SKILL_PATH="$REPO_ROOT/.opencode/skills/verifier-team-loop/SKILL.md"
INSTALLER_PATH="$REPO_ROOT/scripts/install-verifier-team-loop.sh"
DOCS_PATH="$REPO_ROOT/docs/11-verifier-team-loop.md"

TOTAL=0
FAIL=0

check() { # <name> <true|false> [detail]
    local name="$1" ok="$2" detail="${3:-}"
    TOTAL=$((TOTAL + 1))
    if [[ "$ok" == true ]]; then
        printf '  PASS %s\n' "$name"
    else
        FAIL=$((FAIL + 1))
        printf '  FAIL %s %s\n' "$name" "$detail"
    fi
}

read_text() { # <path> -> stdout (empty when missing)
    if [[ -f "$1" ]]; then
        cat -- "$1"
    fi
}

has() { # <text> <needle>
    [[ "$1" == *"$2"* ]]
}

has_all() { # <text> <needle>...
    local text="$1"
    shift
    local needle
    for needle in "$@"; do
        if ! has "$text" "$needle"; then
            return 1
        fi
    done
    return 0
}

count_of() { # <text> <needle> -> occurrence count
    local text="$1" needle="$2" n
    if [[ -z "$text" || -z "$needle" ]]; then
        printf '0'
        return 0
    fi
    n="$(printf '%s' "$text" | grep -oF -- "$needle" 2>/dev/null | wc -l | tr -d ' ')"
    printf '%s' "${n:-0}"
}

bool() { if "$@" >/dev/null 2>&1; then printf 'true'; else printf 'false'; fi; }

# hook_parse <lead|sisyphus> <path> -> "template=<0|1>" "result=<0|1>" "detail=<text>"
hook_parse() {
    python3 - "$1" "$2" <<'PY'
import json
import re
import sys

mode, path = sys.argv[1], sys.argv[2]
EXPECTED = ["v", "run_id", "can_report", "complete", "terminal", "all_pass", "applied", "phase", "conditions"]


def emit(template, result, detail):
    print("template=%d" % template)
    print("result=%d" % result)
    print("detail=" + str(detail).replace("\n", " "))
    sys.exit(0)


try:
    with open(path, encoding="utf-8") as handle:
        text = handle.read()
except OSError as exc:
    emit(0, 0, "cannot read: %s" % exc)

if mode == "lead":
    line = None
    for raw in text.split("\n"):
        candidate = raw.strip()
        if candidate.startswith("VTL_FINAL:"):
            line = candidate
            break
    if line is None:
        emit(0, 0, "no template")
    payload = line[len("VTL_FINAL:"):].strip()
else:
    match = re.search(r"(?m)^[ \t]*VTL_FINAL:[ \t]*(\{.*\})[ \t]*$", text)
    if not match:
        emit(0, 0, "no template")
    payload = match.group(1)

replacements = [
    ('"<report.run_id>"', '"vtl-selftest"'),
    ('"<report.phase>"', '"done"'),
    ('"<path>"', '"verify-01.md"'),
    ('<report.can_report>', 'true'),
    ('<report.complete>', 'true'),
    ('<report.terminal>', 'true'),
    ('<report.all_pass>', 'true'),
    ('<report.applied>', 'true'),
]
for old, new in replacements:
    payload = payload.replace(old, new)

try:
    obj = json.loads(payload)
except Exception as exc:  # noqa: BLE001 - report the parse failure verbatim
    emit(1, 0, exc)

keys = sorted(obj.keys()) if isinstance(obj, dict) else []
keys_ok = keys == sorted(EXPECTED)
conditions = obj.get("conditions") if isinstance(obj, dict) else None
first = conditions[0] if isinstance(conditions, list) and conditions else {}
ok = (
    keys_ok
    and obj.get("v") == 1
    and isinstance(conditions, list)
    and len(conditions) == 1
    and first.get("id") == "C1"
    and first.get("verdict") == "PASS"
    and first.get("checklist") == "verify-01.md"
    and obj.get("can_report") is True
    and obj.get("complete") is True
    and obj.get("applied") is True
    and obj.get("phase") == "done"
)
if mode == "sisyphus":
    ok = ok and obj.get("terminal") is True and obj.get("all_pass") is True

detail = "ok" if ok else ("keys=" + ",".join(keys))
emit(1, 1 if ok else 0, detail)
PY
}

hook_field() { # <hook_output> <field>
    printf '%s\n' "$1" | sed -n "s/^$2=//p" | head -n1
}

printf '[c2-c3] repo: %s\n' "$REPO_ROOT"
printf '[c2-c3] C2 lead/skill contract\n'

lead="$(read_text "$LEAD_PATH")"
check "lead file exists" "$(bool test -f "$LEAD_PATH")" "$LEAD_PATH"
if [[ ! -f "$LEAD_PATH" ]]; then
    printf '[c2-c3] FAIL: lead missing; cannot continue\n' >&2
    exit 1
fi

lead_lower="${lead,,}"

# --- v3 behavior that must never be lost ---
check "lead: primary and no write tools" \
    "$(if has "$lead" "mode: primary" && has "$lead" "edit: false" && has "$lead" "write: false"; then echo true; else echo false; fi)" ""
check "lead: controller ownership stated" "$(bool has "$lead" "verifier-loop-controller")" ""
check "lead: controller-unavailable stop rule" "$(bool has "$lead_lower" "controller unavailable; completion cannot be claimed")" ""
check "lead: v3 loop tools named" \
    "$(if has_all "$lead" "verifier_loop_open" "verifier_loop_status" "verifier_loop_next" \
        "verifier_loop_begin_dispatch" "verifier_loop_wait" "verifier_loop_report" \
        "verifier_loop_record_verdict" "verifier_loop_stop"; then echo true; else echo false; fi)" ""
check "lead: zero needs explicit authorization and reason" \
    "$(if has "$lead" "zero_authorized" && has "$lead" "zero_reason"; then echo true; else echo false; fi)" ""
check "lead: report gate fields kept" \
    "$(if has_all "$lead" "can_report" "complete" "applied"; then echo true; else echo false; fi)" ""
check "lead: fable-method + foreground dispatch" \
    "$(if has "$lead" 'load_skills: ["fable-method"]' && has "$lead" "run_in_background: false"; then echo true; else echo false; fi)" ""
check "lead: quick category for a simple unit" "$(bool has "$lead" 'category: "quick"')" ""
check "lead: FIX line preserved" "$(bool has "$lead" "FIX: Cx previous verdict FAIL")" ""
check "lead: work barrier kept" "$(bool has "$lead" "Work barrier")" ""
check "lead: user-only stop kept" \
    "$(if has "$lead" "USER_STOP" && has "$lead" "VTL_USER_STOP"; then echo true; else echo false; fi)" ""
check "lead: no Parallel-Sisyphus / ps_*" \
    "$(if has "$lead" "No Parallel-Sisyphus" && has "$lead" "ps_*"; then echo true; else echo false; fi)" ""

# --- upstream rules that the 130-line prototype dropped ---
check "lead: instruction precedence merged" "$(bool has "$lead" "Instruction precedence")" ""
check "lead: decision gates 1-7 merged" \
    "$(if has_all "$lead" "Gate 1" "Gate 2" "Gate 3" "Gate 4" "Gate 5" "Gate 6" "Gate 7"; then echo true; else echo false; fi)" ""
check "lead: PURPOSE / PAIN / DEFERRED merged" \
    "$(if has_all "$lead" "PURPOSE:" "PAIN:" "DEFERRED:"; then echo true; else echo false; fi)" ""
check "lead: review verbs merged" \
    "$(if has_all "$lead" "KEEP" "MODIFY" "DELETE"; then echo true; else echo false; fi)" ""
check "lead: DECISION / COST / NEXT merged" \
    "$(if has_all "$lead" "DECISION:" "COST:" "NEXT:"; then echo true; else echo false; fi)" ""
check "lead: STE100 answer style merged" \
    "$(if has "$lead" "ASD-STE100" && has "$lead" "Easy Korean"; then echo true; else echo false; fi)" ""
check "lead: derivation + assumption label merged" \
    "$(if has "$lead" "Deriving conditions" && has "$lead" "(assumption)"; then echo true; else echo false; fi)" ""
check "lead: failure modes + pre-send checklist merged" \
    "$(if has "$lead" "Failure modes to avoid" && has "$lead" "Pre-send checklist"; then echo true; else echo false; fi)" ""
check "lead: stale fanout_ok removed" "$(if has "$lead" "fanout_ok"; then echo false; else echo true; fi)" ""

# --- structured, testable final text hook ---
check "hook: section present" "$(bool has "$lead" "## Final text hook")" ""
check "hook: marker and fixed keys present" \
    "$(if has_all "$lead" "VTL_FINAL:" '"v":1' '"run_id"' '"can_report"' '"complete"' \
        '"terminal"' '"all_pass"' '"applied"' '"phase"' '"conditions"' '"checklist"'; then echo true; else echo false; fi)" ""
check "hook: exactly-once and valid JSON stated" \
    "$(if has "$lead" "exactly one line" && has "$lead" "valid JSON" && has "$lead" "exactly once"; then echo true; else echo false; fi)" ""
check "hook: verdict enum stated" \
    "$(if has "$lead" "PASS" && has "$lead" "FAIL" && has "$lead" "BLOCKED"; then echo true; else echo false; fi)" ""
check "hook: complete=false maps to not done/blocked" \
    "$(if has "$lead" "not done" && has "$lead" "blocked"; then echo true; else echo false; fi)" ""
check "hook: done also requires applied or zero conditions" \
    "$(bool has "$lead" '(`applied` is true or `conditions` is empty)')" ""

lead_hook="$(hook_parse lead "$LEAD_PATH")"
check "hook: template line found" \
    "$(if [[ "$(hook_field "$lead_hook" template)" == 1 ]]; then echo true; else echo false; fi)" ""
check "hook: template parses to the fixed key set" \
    "$(if [[ "$(hook_field "$lead_hook" result)" == 1 ]]; then echo true; else echo false; fi)" \
    "$(hook_field "$lead_hook" detail)"

# --- track (b) Verifier-Sisyphus response contract ---
printf '[c2-c3] track (b) Verifier-Sisyphus contract\n'
sis="$(read_text "$SIS_PATH")"
check "sisyphus: file exists" "$(bool test -f "$SIS_PATH")" "$SIS_PATH"
check "sisyphus: response-contract section" "$(bool has "$sis" "## 0.")" ""
check "sisyphus: gates 1-7 present" \
    "$(if has_all "$sis" "Gate 1" "Gate 2" "Gate 3" "Gate 4" "Gate 5" "Gate 6" "Gate 7"; then echo true; else echo false; fi)" ""
check "sisyphus: engine cap policy (no 5-condition cap)" "$(bool has "$sis" "does not use the 5-condition cap")" ""
check "sisyphus: final text hook section" "$(bool has "$sis" "## 6. Final text hook")" ""
check "sisyphus: VTL_FINAL fixed keys present" \
    "$(if has_all "$sis" "VTL_FINAL:" '"v":1' '"run_id"' '"can_report"' '"complete"' \
        '"terminal"' '"all_pass"' '"applied"' '"phase"' '"conditions"' '"checklist"'; then echo true; else echo false; fi)" ""
check "sisyphus: hook exactly-once and valid JSON" \
    "$(if has "$sis" "exactly one line" && has "$sis" "valid JSON" && has "$sis" "exactly once"; then echo true; else echo false; fi)" ""
check "sisyphus: hook value source is vs_view report" \
    "$(if has "$sis" "vs_view" && has "$sis" "report"; then echo true; else echo false; fi)" ""
check "sisyphus: answer style STE-100 merged" \
    "$(if has "$sis" "ASD-STE100" && has "$sis" "## 7."; then echo true; else echo false; fi)" ""
check "sisyphus: pre-send checklist section" "$(bool has "$sis" "## 8. Pre-send checklist")" ""
check "sisyphus: pre-send has 11 items" \
    "$(if [[ "$(count_of "$sis" "- [ ]")" -ge 11 ]]; then echo true; else echo false; fi)" \
    "count=$(count_of "$sis" "- [ ]")"

sis_hook="$(hook_parse sisyphus "$SIS_PATH")"
check "sisyphus: VTL_FINAL template line found" \
    "$(if [[ "$(hook_field "$sis_hook" template)" == 1 ]]; then echo true; else echo false; fi)" ""
check "sisyphus: VTL_FINAL template parses to the fixed key set" \
    "$(if [[ "$(hook_field "$sis_hook" result)" == 1 ]]; then echo true; else echo false; fi)" \
    "$(hook_field "$sis_hook" detail)"

printf '[c2-c3] C3 skill ownership\n'
skill="$(read_text "$SKILL_PATH")"
check "skill file exists" "$(bool test -f "$SKILL_PATH")" "$SKILL_PATH"
check "skill: ownership section" "$(bool has "$skill" "## File ownership (single source of truth)")" ""
check "skill: four OWNER=repo lines" \
    "$(if [[ "$(count_of "$skill" "OWNER=repo")" -eq 4 ]]; then echo true; else echo false; fi)" \
    "count=$(count_of "$skill" "OWNER=repo")"
check "skill: upstream baseline line" "$(bool has "$skill" "OWNER=baseline")" ""
check "skill: canonical deployer named" \
    "$(if has "$skill" "scripts/sync-global-config.ps1" || has "$skill" "scripts/sync-global-config.sh"; then echo true; else echo false; fi)" ""
check "skill: installer guard described" \
    "$(if (has "$skill" "install-verifier-team-loop.ps1" || has "$skill" "install-verifier-team-loop.sh") \
        && (has "$skill" "-IncludeRepoOwned" || has "$skill" "--include-repo-owned") \
        && (has "$skill" "-Force" || has "$skill" "--force"); then echo true; else echo false; fi)" ""
check "skill: blocked overwrite described" \
    "$(if has "$skill" "foreign" && has "$skill" "newer"; then echo true; else echo false; fi)" ""
check "skill: final hook referenced" "$(bool has "$skill" "VTL_FINAL")" ""
check "skill: report gate kept" "$(bool has "$skill" "verifier_loop_report")" ""

printf '[c2-c3] C3 installer policy (scripts/install-verifier-team-loop.sh)\n'
inst="$(read_text "$INSTALLER_PATH")"
check "installer file exists" "$(bool test -f "$INSTALLER_PATH")" "$INSTALLER_PATH"

ref_pin="$(printf '%s\n' "$inst" | grep -oE "^PINNED_REF='[0-9a-fA-F]{40}'" | head -n1)"
check "installer: default Ref is a full 40-hex SHA" \
    "$(if [[ -n "$ref_pin" ]]; then echo true; else echo false; fi)" "no match"
check "installer: documented pin is 40-hex" \
    "$(if [[ -n "$ref_pin" ]]; then echo true; else echo false; fi)" "no match"
check "installer: default Ref equals documented pin" \
    "$(if [[ -n "$ref_pin" ]] && has "$inst" 'REF="$PINNED_REF"'; then echo true; else echo false; fi)" "Ref/pin mismatch"

check "installer: HEAD pin verification present" \
    "$(if has "$inst" "rev-parse HEAD" && has "$inst" "rev-parse --verify" && has "$inst" '${REF}^{commit}'; then echo true; else echo false; fi)" ""
check "installer: overwrite decisions implemented" \
    "$(if has_all "$inst" "overwrite_decision" "SKIP_IDENTICAL" "UPDATE_MANAGED" "BLOCKED_FOREIGN" "BLOCKED_NEWER"; then echo true; else echo false; fi)" ""
check "installer: repo-owned skipped by default" \
    "$(if has "$inst" "deploy_scope" && has "$inst" "repo-owned; canonical deployer is scripts/sync-global-config.sh"; then echo true; else echo false; fi)" ""
check "installer: explicit opt-ins exist" \
    "$(if has "$inst" "--include-repo-owned" && has "$inst" "--force" && has "$inst" "--allow-floating-ref"; then echo true; else echo false; fi)" ""
check "installer: blocked copy exits 3" \
    "$(if has "$inst" "exit 3" && has "$inst" "BLOCKED_"; then echo true; else echo false; fi)" ""
check "installer: manifest path recorded" "$(bool has "$inst" ".verifier-team-loop-install.json")" ""
check "installer: repo-owned source is the repo, not upstream" \
    "$(if has "$inst" "source_root()" && has "$inst" 'if [[ "$owner" == repo ]]'; then echo true; else echo false; fi)" ""
check "installer: manifest records source_root" "$(bool has "$inst" '"source_root":')" ""

# Run the installer's offline self-test in a child process.
self_out=""
self_exit=1
if [[ -f "$INSTALLER_PATH" ]]; then
    self_out="$(bash "$INSTALLER_PATH" --self-test 2>&1)"
    self_exit=$?
fi
self_pass_count="$(printf '%s\n' "$self_out" | grep -cE '^[[:space:]]*PASS ' || true)"
check "installer: --self-test exits 0" \
    "$(if [[ "$self_exit" -eq 0 ]]; then echo true; else echo false; fi)" "exit=$self_exit"
check "installer: --self-test reports PASS" \
    "$(if has "$self_out" "SELFTEST PASS" && [[ "${self_pass_count:-0}" -ge 20 ]]; then echo true; else echo false; fi)" \
    "passes=$self_pass_count exit=$self_exit"

printf '[c2-c3] docs/11 alignment\n'
docs="$(read_text "$DOCS_PATH")"
check "docs: ownership section" "$(bool has "$docs" "single source of truth")" ""
check "docs: four OWNER=repo lines" \
    "$(if [[ "$(count_of "$docs" "OWNER=repo")" -eq 4 ]]; then echo true; else echo false; fi)" \
    "count=$(count_of "$docs" "OWNER=repo")"
check "docs: baseline owner line" "$(bool has "$docs" "OWNER=baseline")" ""
check "docs: installer guard documented" \
    "$(if (has "$docs" "-SelfTest" || has "$docs" "--self-test") \
        && (has "$docs" "-IncludeRepoOwned" || has "$docs" "--include-repo-owned") \
        && has "$docs" "BLOCKED_NEWER"; then echo true; else echo false; fi)" ""
check "docs: install -> sync -> verify order" "$(bool has "$docs" "install -> sync -> verify")" ""
check "docs: 374/130 interpretation recorded" \
    "$(if has "$docs" "374/130" && has "$docs" "APPLY-REPORT.md:13"; then echo true; else echo false; fi)" ""

printf '\n'
if (( FAIL > 0 )); then
    printf '[c2-c3] FAIL %d/%d\n' "$FAIL" "$TOTAL"
    exit 1
fi
printf '[c2-c3] PASS %d/%d\n' "$TOTAL" "$TOTAL"
exit 0
