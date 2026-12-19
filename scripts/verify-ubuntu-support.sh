#!/usr/bin/env bash
# scripts/verify-ubuntu-support.sh
# ────────────────────────────────────────────────────────────────────
# Re-runnable verification for the Ubuntu/Linux port of this repository.
#
# Every subcommand performs a real check and prints exactly one line:
#   PASS <name>
#   FAIL <name>: <reason>
# and exits 0 (PASS) or 1 (FAIL). Detail goes to a temporary log; a FAIL
# reason is the last actionable line of that log. A check that cannot run in
# this environment fails with the honest reason instead of claiming PASS.
#
# Usage:
#   scripts/verify-ubuntu-support.sh --list
#   scripts/verify-ubuntu-support.sh <subcommand>
#   scripts/verify-ubuntu-support.sh -h|--help
#
# Subcommands (19, plus --list):
#   static              bash -n, shellcheck -S warning, BOM/CRLF, exec bit
#   pairing             every scripts/*.ps1 has a same-named .sh (37/37)
#   plugin-gate         check-plugin-exports.mjs + .test/_smoke.js
#   global-plugins      4 behavior plugins exist in the global config, cmp, --verify
#   config              no %USERPROFILE%, no unresolved plugin spec, debug config rc0
#   xdg-refs            3 ported scripts: 0 literal $HOME config / .ps1 guidance
#   harness-static      fake bootstrap, no repo node_modules, evidence not deleted
#   e2e-portable        3 portable e2e .sh: bash -n, no Windows tokens, EXIT trap
#   supervisor-static   guard probe keys, PHASE3 tokens, opt-in probe, orphan cleanup
#   docs                doc references resolve; RESTRICTION-SURFACES covers .sh
#   help-static         37 ported scripts answer -h/--help with exit 0
#   global-runtime      /tmp debug config: 4 behavior plugin origins, import 4/4
#   arch-both           architecture invariants 9/9 in this tree and a clean copy
#   diagnose-clean      diagnose-opencode-env from /tmp: exit 0, 0 warnings
#   sandbox-onboarding  copied config tree only, no sync-all: 3 read commands rc0
#   user-smoke          one real `opencode run --auto` in /tmp (600 s limit)
#   behavior-e2e        .test/_e2e.js >=6 passed + bash-timeout rejection
#   idempotent          sync-all twice: identical output, <=3 backups
#   engine-hardening    ':' ';' command split + ledger merge loses no event
#
# NOTE: user-smoke, idempotent, arch-both and sandbox-onboarding write outside
# the repo (real global config, os.tmpdir, generated evidence). Run them when
# you intend to verify a machine, not during a read-only review.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/verify-ubuntu.XXXXXX")"

cleanup() {
    rm -rf -- "$TMP_ROOT"
}
trap cleanup EXIT

SUBCOMMANDS=(
    static
    pairing
    plugin-gate
    global-plugins
    config
    xdg-refs
    harness-static
    e2e-portable
    supervisor-static
    docs
    help-static
    global-runtime
    arch-both
    diagnose-clean
    sandbox-onboarding
    user-smoke
    behavior-e2e
    idempotent
    engine-hardening
)

usage() {
    cat <<'EOF'
Usage: scripts/verify-ubuntu-support.sh --list
       scripts/verify-ubuntu-support.sh <subcommand>
       scripts/verify-ubuntu-support.sh -h|--help

Each subcommand prints one line "PASS <name>" or "FAIL <name>: <reason>"
and exits 0 or 1. Run --list for the names.
EOF
}

config_dir() {
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
}

# ── check plumbing ─────────────────────────────────────────────────
# check <name> <function> — captures all detail, prints one verdict line.
check() {
    local name="$1" fn="$2" rc reason log
    log="$TMP_ROOT/$name.log"
    "$fn" >"$log" 2>&1
    rc=$?
    if [[ $rc -eq 0 ]]; then
        printf 'PASS %s\n' "$name"
        return 0
    fi
    reason="$(grep -aE 'FAIL|ERROR|missing|not found|differs|nonzero|timeout|exit [1-9]' "$log" | tail -n 1)"
    if [[ -z "$reason" ]]; then
        reason="$(tail -n 1 "$log")"
    fi
    if [[ -z "$reason" ]]; then
        reason="exit $rc"
    fi
    printf 'FAIL %s: %s\n' "$name" "${reason:0:400}"
    return 1
}

fail() {
    printf 'FAIL: %s\n' "$*"
    return 1
}

# ── static ─────────────────────────────────────────────────────────
check_static() {
    local f files=() hex
    for f in "$REPO_ROOT"/scripts/*.sh "$REPO_ROOT"/scripts/lib/common.sh; do
        files+=("$f")
    done
    for f in "${files[@]}"; do
        bash -n "$f" || { fail "bash -n $f"; return 1; }
    done
    command -v shellcheck >/dev/null 2>&1 || { fail "shellcheck not installed"; return 1; }
    shellcheck -S warning "${files[@]}" || { fail "shellcheck -S warning reported findings"; return 1; }
    for f in "${files[@]}"; do
        hex="$(head -c 3 "$f" | od -An -tx1 | tr -d ' \n')"
        if [[ "$hex" == "efbbbf" ]]; then fail "BOM in $f"; return 1; fi
        if LC_ALL=C grep -q $'\r' "$f"; then fail "CRLF in $f"; return 1; fi
    done
    for f in "$REPO_ROOT"/scripts/*.sh; do
        if [[ ! -x "$f" ]]; then fail "not executable: $f"; return 1; fi
    done
    printf 'OK: %s files pass bash -n, shellcheck, BOM/CRLF, exec bit\n' "${#files[@]}"
}

# ── pairing ────────────────────────────────────────────────────────
check_pairing() {
    local p total=0 ok=0
    for p in "$REPO_ROOT"/scripts/*.ps1; do
        total=$((total + 1))
        if [[ ! -f "${p%.ps1}.sh" ]]; then
            fail "missing port for $(basename "$p")"
            return 1
        fi
        ok=$((ok + 1))
    done
    if [[ $total -ne 37 ]]; then
        fail "expected 37 .ps1 files, found $total"
        return 1
    fi
    printf '%s/%s pairing intact\n' "$ok" "$total"
}

# ── plugin-gate ────────────────────────────────────────────────────
check_plugin_gate() {
    command -v node >/dev/null 2>&1 || { fail "node not installed"; return 1; }
    ( cd "$REPO_ROOT" && node scripts/check-plugin-exports.mjs ) || { fail "check-plugin-exports.mjs"; return 1; }
    ( cd "$REPO_ROOT/.opencode/plugins/.test" && node _smoke.js ) || { fail "_smoke.js"; return 1; }
    printf 'OK: plugin export gate + smoke\n'
}

# ── global-plugins ─────────────────────────────────────────────────
check_global_plugins() {
    local gcfg n repo global
    gcfg="$(config_dir)"
    for n in outlines-tools instructor-tools guardrails-validator sycophancy-defense; do
        repo="$REPO_ROOT/.opencode/plugins/$n.js"
        global="$gcfg/.opencode/plugins/$n.js"
        [[ -f "$global" ]] || { fail "missing global plugin $global"; return 1; }
        cmp -s "$repo" "$global" || { fail "global plugin differs: $global"; return 1; }
    done
    bash "$REPO_ROOT/scripts/sync-global-config.sh" --verify || { fail "sync-global-config --verify"; return 1; }
    printf 'OK: 4 behavior plugins match and --verify passed\n'
}

# ── config ─────────────────────────────────────────────────────────
check_config() {
    local out rc
    command -v opencode >/dev/null 2>&1 || { fail "opencode not installed"; return 1; }
    if grep -q 'USERPROFILE' "$REPO_ROOT/opencode.jsonc"; then
        fail "literal %USERPROFILE% in opencode.jsonc"
        return 1
    fi
    out="$TMP_ROOT/config-debug.json"
    ( cd /tmp && timeout 120 opencode debug config </dev/null ) >"$out" 2>"$TMP_ROOT/config-debug.err"
    rc=$?
    if [[ $rc -ne 0 ]]; then
        fail "opencode debug config exit $rc"
        tail -n 2 "$TMP_ROOT/config-debug.err"
        return 1
    fi
    python3 - "$out" <<'PY'
import json
import os
import sys

data = json.load(open(sys.argv[1]))
bad = []
for spec in data.get("plugin") or []:
    if isinstance(spec, str) and spec.startswith("file://"):
        path = spec[len("file://"):]
        if not os.path.exists(path):
            bad.append(spec)
print("unresolved_spec=%d" % len(bad))
if bad:
    print("FAIL: unresolved plugin spec %s" % bad[0])
    raise SystemExit(1)
PY
    if [[ $? -ne 0 ]]; then return 1; fi
    printf 'OK: %%USERPROFILE%%=0, unresolved spec=0, debug config rc0\n'
}

# ── xdg-refs ───────────────────────────────────────────────────────
check_xdg_refs() {
    local f code home_lit ps1 verbs
    local sh_files=(
        scripts/audit-agent-capabilities.sh
        scripts/probe-agent-tools.sh
        scripts/verify-opencode-supervisor.sh
    )
    local md=".opencode/agents/Verifier-Sisyphus.md"
    # A .ps1 is "guidance" only when a line offers it as something to run/use.
    # Provenance notes ("port of X.ps1") and platform-fallback defaults are not
    # Ubuntu guidance, so a directive verb must sit on the same line as .ps1.
    verbs='(^|[^[:alnum:]_])(run|use|execute|invoke|launch|call)([^[:alnum:]_]|$)'
    for f in "${sh_files[@]}"; do
        [[ -f "$REPO_ROOT/$f" ]] || { fail "missing $f"; return 1; }
        code="$(grep -vE '^[[:space:]]*#' "$REPO_ROOT/$f")"
        home_lit="$(printf '%s\n' "$code" | grep -cF '$HOME/.config/opencode' || true)"
        if [[ "$home_lit" != "0" ]]; then
            fail "$f literal-\$HOME/.config/opencode=$home_lit"
            return 1
        fi
        ps1="$(grep -E '\.ps1' "$REPO_ROOT/$f" | grep -cE "$verbs" || true)"
        if [[ "$ps1" != "0" ]]; then
            fail "$f .ps1-guidance=$ps1"
            return 1
        fi
    done
    [[ -f "$REPO_ROOT/$md" ]] || { fail "missing $md"; return 1; }
    ps1="$(grep -c '\.ps1' "$REPO_ROOT/$md" || true)"
    if [[ "$ps1" != "0" ]]; then
        fail "$md .ps1-guidance=$ps1"
        return 1
    fi
    printf 'OK: 3 scripts 0 literal $HOME/.config/opencode, 4 files 0 .ps1 guidance\n'
}

# ── harness-static ─────────────────────────────────────────────────
check_harness_static() {
    local h="$REPO_ROOT/tests/verifier-loop-v3/w3-harness.mjs"
    local a="$REPO_ROOT/tests/verifier-loop-v3/architecture-invariants.mjs"
    local f="$REPO_ROOT/tests/verifier-loop-v3/fake-plugin.mjs"
    [[ -f "$h" && -f "$a" && -f "$f" ]] || { fail "harness files missing"; return 1; }
    grep -q 'createPluginSandbox' "$a" || { fail "arch harness does not use fake bootstrap"; return 1; }
    grep -q 'FAKE_PLUGIN_INDEX\|buildSandbox' "$h" || { fail "w3 harness has no fake bootstrap"; return 1; }
    grep -q 'mkdtempSync' "$f" || { fail "fake bootstrap is not temp-based"; return 1; }
    if grep -q 'from "@opencode-ai/plugin"' "$h" "$a"; then
        fail "harness imports the real plugin package"
        return 1
    fi
    grep -q 'mkdirSync(EVIDENCE' "$h" || { fail "w3 harness does not create evidence dir explicitly"; return 1; }
    if grep -qE 'rmSync\((EVIDENCE|.*evidence)' "$h" "$a"; then
        fail "harness deletes evidence"
        return 1
    fi
    printf 'OK: fake bootstrap, no real plugin import, evidence kept\n'
}

# ── e2e-portable ───────────────────────────────────────────────────
check_e2e_portable() {
    local f
    local files=(
        tests/verifier-progress/run_e2e_lead.sh
        tests/verifier-progress/run_e2e_vs.sh
        tests/verifier-loop-v3/test-c2-c3-contract.sh
    )
    for f in "${files[@]}"; do
        [[ -f "$REPO_ROOT/$f" ]] || { fail "missing $f"; return 1; }
        bash -n "$REPO_ROOT/$f" || { fail "bash -n $f"; return 1; }
        if grep -vE '^[[:space:]]*#' "$REPO_ROOT/$f" | grep -nE 'pwsh|Start-Process|C:\\|%USERPROFILE%'; then
            fail "Windows token in $f"
            return 1
        fi
    done
    for f in tests/verifier-progress/run_e2e_lead.sh tests/verifier-progress/run_e2e_vs.sh; do
        grep -q 'trap .*EXIT' "$REPO_ROOT/$f" || { fail "missing EXIT trap in $f"; return 1; }
    done
    printf 'OK: 3 portable e2e scripts; 2 process owners trap EXIT\n'
}

# ── supervisor-static ──────────────────────────────────────────────
check_supervisor_static() {
    local v="$REPO_ROOT/scripts/verify-opencode-supervisor.sh"
    local c="$REPO_ROOT/scripts/opencode-crash-cleanup.sh"
    local p="$REPO_ROOT/scripts/probe-agent-tools.sh"
    [[ -f "$v" && -f "$c" && -f "$p" ]] || { fail "supervisor files missing"; return 1; }
    grep -q 'blockedWithoutTimeout' "$v" || { fail "guard probe key blockedWithoutTimeout missing"; return 1; }
    grep -q 'allowedWithTimeout' "$v" || { fail "guard probe key allowedWithTimeout missing"; return 1; }
    grep -q 'PHASE3_START' "$v" || { fail "PHASE3_START token missing"; return 1; }
    grep -q 'PHASE3_END' "$v" || { fail "PHASE3_END token missing"; return 1; }
    grep -q 'orphan' "$c" || { fail "orphan cleanup missing"; return 1; }
    grep -q 'descendant' "$c" || { fail "descendant cleanup missing"; return 1; }
    grep -q 'default path launches NOTHING' "$p" || { fail "probe is not opt-in"; return 1; }
    grep -q -- '--run' "$p" || { fail "probe --run flag missing"; return 1; }
    printf 'OK: probe keys, PHASE3, opt-in probe, orphan cleanup present\n'
}

# ── docs ───────────────────────────────────────────────────────────
check_docs() {
    local d="$REPO_ROOT/docs/2026-11-27-ubuntu-port.md"
    local f name refs=()
    for f in "$d" "$REPO_ROOT/docs/12-verifier-sisyphus.md" "$REPO_ROOT/AGENTS.md" "$REPO_ROOT/README.md" "$REPO_ROOT/scripts/verify-ubuntu-support.sh"; do
        [[ -f "$f" ]] || { fail "documented file missing: $f"; return 1; }
    done
    grep -q 'verify-ubuntu-support.sh' "$d" || { fail "ubuntu-port doc does not mention the verifier"; return 1; }
    grep -q 'RESTRICTION-SURFACES' "$d" || { fail "RESTRICTION-SURFACES section missing"; return 1; }
    if ! awk '/RESTRICTION-SURFACES/{seen=1} seen && /\.sh/{found=1} END{exit found?0:1}' "$d"; then
        fail "RESTRICTION-SURFACES does not cover .sh"
        return 1
    fi
    for f in "$REPO_ROOT/README.md" "$REPO_ROOT/AGENTS.md" "$REPO_ROOT/docs/12-verifier-sisyphus.md"; do
        grep -q 'verify-ubuntu-support.sh' "$f" || { fail "$(basename "$f") does not mention the verifier"; return 1; }
    done
    for name in "${SUBCOMMANDS[@]}"; do
        grep -qF -- "$name" "$d" || { fail "ubuntu-port doc does not list subcommand $name"; return 1; }
    done
    while IFS= read -r f; do
        refs+=("$f")
    done < <(grep -oE 'scripts/[A-Za-z0-9._-]+\.sh' "$d" | sort -u)
    for f in "${refs[@]}"; do
        [[ -f "$REPO_ROOT/$f" ]] || { fail "doc references missing $f"; return 1; }
    done
    printf 'OK: doc references resolve, all 20 subcommands listed, .sh restriction surface\n'
}

# ── help-static ────────────────────────────────────────────────────
check_help_static() {
    local p s count=0 rc
    for p in "$REPO_ROOT"/scripts/*.ps1; do
        s="${p%.ps1}.sh"
        [[ -f "$s" ]] || { fail "missing $s"; return 1; }
        timeout 15 bash "$s" --help </dev/null >/dev/null 2>&1
        rc=$?
        if [[ $rc -ne 0 ]]; then
            fail "$(basename "$s") --help exit $rc"
            return 1
        fi
        count=$((count + 1))
    done
    if [[ $count -ne 37 ]]; then fail "expected 37 ports, checked $count"; return 1; fi
    printf 'OK: %s/37 scripts answer --help with exit 0\n' "$count"
}

# ── global-runtime ─────────────────────────────────────────────────
check_global_runtime() {
    local out rc gcfg n
    command -v opencode >/dev/null 2>&1 || { fail "opencode not installed"; return 1; }
    command -v node >/dev/null 2>&1 || { fail "node not installed"; return 1; }
    out="$TMP_ROOT/runtime-config.json"
    ( cd /tmp && timeout 180 opencode debug config </dev/null ) >"$out" 2>"$TMP_ROOT/runtime-config.err"
    rc=$?
    if [[ $rc -ne 0 ]]; then fail "debug config exit $rc"; tail -n 2 "$TMP_ROOT/runtime-config.err"; return 1; fi
    python3 - "$out" <<'PY'
import json
import sys

data = json.load(open(sys.argv[1]))
names = ["outlines-tools.js", "instructor-tools.js", "guardrails-validator.js", "sycophancy-defense.js"]
origins = data.get("plugin_origins") or []
found = []
for name in names:
    suffix = "/.opencode/plugins/" + name
    if any(isinstance(o, dict) and str(o.get("spec", "")).endswith(suffix) for o in origins):
        found.append(name)
print("behavior_origins=%d/4" % len(found))
if len(found) != 4:
    print("FAIL: behavior plugin origins %s" % sorted(set(names) - set(found)))
    raise SystemExit(1)
PY
    if [[ $? -ne 0 ]]; then return 1; fi
    gcfg="$(config_dir)"
    for n in outlines-tools instructor-tools guardrails-validator sycophancy-defense; do
        node --input-type=module -e 'import(process.argv[1]).then(() => process.exit(0), (e) => { console.error(e && e.message ? e.message : e); process.exit(1); })' \
            "file://$gcfg/.opencode/plugins/$n.js" || { fail "import failed: $n.js"; return 1; }
    done
    printf 'OK: 4 origins from /tmp, import 4/4\n'
}

# ── arch-both ──────────────────────────────────────────────────────
check_arch_both() {
    local cur="$TMP_ROOT/arch-current.log" clean rc
    command -v node >/dev/null 2>&1 || { fail "node not installed"; return 1; }
    ( cd "$REPO_ROOT" && timeout 300 node tests/verifier-loop-v3/architecture-invariants.mjs ) >"$cur" 2>&1
    rc=$?
    grep -q 'ARCH RESULT PASS 9/9' "$cur" || { fail "current tree rc=$rc (no 9/9)"; tail -n 3 "$cur"; return 1; }
    clean="$TMP_ROOT/arch-clean"
    mkdir -p "$clean/.opencode" "$clean/tests"
    cp -a "$REPO_ROOT/.opencode/plugins" "$clean/.opencode/"
    cp -a "$REPO_ROOT/tests/verifier-loop-v3" "$clean/tests/"
    if [[ -d "$clean/.opencode/plugins/node_modules" ]]; then
        fail "clean copy unexpectedly contains node_modules"
        return 1
    fi
    ( cd "$clean" && timeout 300 node tests/verifier-loop-v3/architecture-invariants.mjs ) >"$clean/out.log" 2>&1
    rc=$?
    grep -q 'ARCH RESULT PASS 9/9' "$clean/out.log" || { fail "clean copy rc=$rc (no 9/9)"; tail -n 3 "$clean/out.log"; return 1; }
    printf 'OK: current 9/9, clean copy 9/9\n'
}

# ── diagnose-clean ─────────────────────────────────────────────────
check_diagnose_clean() {
    local out rc
    out="$TMP_ROOT/diagnose.json"
    ( cd /tmp && timeout 180 "$REPO_ROOT/scripts/diagnose-opencode-env.sh" --cwd /tmp ) >"$out" 2>"$TMP_ROOT/diagnose.err"
    rc=$?
    python3 - "$out" "$rc" <<'PY'
import json
import sys

rc = int(sys.argv[2])
try:
    data = json.load(open(sys.argv[1]))
except Exception as exc:  # noqa: BLE001 - report the parse failure as the reason
    print("FAIL: diagnose output is not JSON: %s" % exc)
    raise SystemExit(1)
checks = data.get("checks") or []
critical = [c for c in checks if c.get("severity") == "critical" and not c.get("pass")]
warning = [c for c in checks if c.get("severity") == "warning" and not c.get("pass")]
print("rc=%d critical=%d warning=%d" % (rc, len(critical), len(warning)))
if rc != 0 or critical or warning:
    first = (critical + warning)[0].get("id") if (critical + warning) else "exit"
    print("FAIL: diagnose rc=%d critical=%d warning=%d first=%s" % (rc, len(critical), len(warning), first))
    raise SystemExit(1)
PY
    if [[ $? -ne 0 ]]; then return 1; fi
    printf 'OK: diagnose from /tmp rc0, 0 warnings\n'
}

# ── sandbox-onboarding ─────────────────────────────────────────────
check_sandbox_onboarding() {
    local sb before after cmd rc
    local gcfg
    gcfg="$(config_dir)"
    [[ -d "$gcfg" ]] || { fail "global config dir missing: $gcfg"; return 1; }
    command -v opencode >/dev/null 2>&1 || { fail "opencode not installed"; return 1; }
    sb="$TMP_ROOT/onboarding"
    mkdir -p "$sb/home/.config"
    cp -a "$gcfg" "$sb/home/.config/opencode"
    before="$(stat -c '%Y:%s' "$HOME/.omo/omo.jsonc" 2>/dev/null || echo missing)"
    for cmd in "debug config" "agent list" "debug skill"; do
        # shellcheck disable=SC2086  # cmd is an intentional word list
        env -i HOME="$sb/home" PATH="$PATH" XDG_CONFIG_HOME="$sb/home/.config" \
            XDG_DATA_HOME="$sb/home/.local/share" timeout 120 opencode $cmd </dev/null \
            >"$sb/out.txt" 2>"$sb/err.txt"
        rc=$?
        if [[ $rc -ne 0 ]]; then
            fail "opencode $cmd exit $rc"
            tail -n 2 "$sb/err.txt"
            return 1
        fi
        if [[ ! -s "$sb/out.txt" ]]; then fail "opencode $cmd produced no output"; return 1; fi
    done
    after="$(stat -c '%Y:%s' "$HOME/.omo/omo.jsonc" 2>/dev/null || echo missing)"
    if [[ "$before" != "$after" ]]; then
        fail "real ~/.omo was modified during sandbox onboarding"
        return 1
    fi
    if [[ -e "$sb/home/auth.json" ]]; then
        fail "sandbox unexpectedly created auth.json"
        return 1
    fi
    printf 'OK: config-only sandbox, no sync-all, 3 commands rc0, real ~/.omo untouched\n'
}

# ── user-smoke ─────────────────────────────────────────────────────
check_user_smoke() {
    local sb rc
    command -v opencode >/dev/null 2>&1 || { fail "opencode not installed"; return 1; }
    sb="$TMP_ROOT/user-smoke"
    mkdir -p "$sb"
    ( cd "$sb" && timeout 600 opencode run --auto \
        "TASK: create a file named smoke.txt in the current directory containing exactly READY. Then answer DONE." \
        </dev/null ) >"$sb/out.txt" 2>"$sb/err.txt"
    rc=$?
    if [[ $rc -eq 124 ]]; then fail "opencode run --auto timed out at 600s"; return 1; fi
    if [[ $rc -ne 0 ]]; then
        fail "opencode run --auto exit $rc"
        tail -n 2 "$sb/err.txt"
        return 1
    fi
    [[ -f "$sb/smoke.txt" ]] || { fail "opencode run --auto did not create smoke.txt"; tail -n 3 "$sb/out.txt"; return 1; }
    printf 'OK: opencode run --auto created smoke.txt within 600s\n'
}

# ── behavior-e2e ───────────────────────────────────────────────────
check_behavior_e2e() {
    local out rc passed failed
    command -v node >/dev/null 2>&1 || { fail "node not installed"; return 1; }
    out="$TMP_ROOT/e2e.log"
    ( cd "$REPO_ROOT/.opencode/plugins/.test" && node _e2e.js ) >"$out" 2>&1
    rc=$?
    if [[ $rc -ne 0 ]]; then fail "_e2e.js exit $rc"; tail -n 3 "$out"; return 1; fi
    passed="$(sed -n 's/^E2E Tests: \([0-9][0-9]*\) passed, \([0-9][0-9]*\) failed$/\1/p' "$out" | tail -n 1)"
    failed="$(sed -n 's/^E2E Tests: \([0-9][0-9]*\) passed, \([0-9][0-9]*\) failed$/\2/p' "$out" | tail -n 1)"
    [[ -n "$passed" && -n "$failed" ]] || { fail "cannot parse _e2e.js summary"; return 1; }
    if [[ "$failed" != "0" || "$passed" -lt 6 ]]; then
        fail "_e2e.js passed=$passed failed=$failed (need >=6 and 0 failures)"
        return 1
    fi
    grep -q 'bash-timeout-guard: blocks a bash call without timeout' "$out" || {
        fail "bash-timeout rejection case did not run"
        return 1
    }
    printf 'OK: _e2e.js %s passed, 0 failed, bash-timeout rejection present\n' "$passed"
}

# ── idempotent ─────────────────────────────────────────────────────
check_idempotent() {
    local gcfg omocfg h1 h2 n rc
    gcfg="$(config_dir)"
    omocfg="$HOME/.omo/omo.jsonc"
    ( cd "$REPO_ROOT" && timeout 300 bash scripts/sync-all.sh ) >"$TMP_ROOT/sync1.log" 2>&1
    rc=$?
    if [[ $rc -ne 0 ]]; then fail "first sync-all exit $rc"; tail -n 3 "$TMP_ROOT/sync1.log"; return 1; fi
    h1="$(sha256sum "$gcfg/opencode.jsonc" "$omocfg" 2>/dev/null)"
    ( cd "$REPO_ROOT" && timeout 300 bash scripts/sync-all.sh ) >"$TMP_ROOT/sync2.log" 2>&1
    rc=$?
    if [[ $rc -ne 0 ]]; then fail "second sync-all exit $rc"; tail -n 3 "$TMP_ROOT/sync2.log"; return 1; fi
    h2="$(sha256sum "$gcfg/opencode.jsonc" "$omocfg" 2>/dev/null)"
    [[ "$h1" == "$h2" ]] || { fail "sync-all is not idempotent (hash changed)"; return 1; }
    n="$(find "$gcfg" -maxdepth 1 -name 'opencode.jsonc.bak.*' | wc -l)"
    if [[ "$n" -gt 3 ]]; then fail "opencode.jsonc backups=$n (>3)"; return 1; fi
    n="$(find "$(dirname "$omocfg")" -maxdepth 1 -name 'omo.jsonc.bak.*' | wc -l)"
    if [[ "$n" -gt 3 ]]; then fail "omo.jsonc backups=$n (>3)"; return 1; fi
    printf 'OK: two sync-all runs identical, backups <=3\n'
}

# ── engine-hardening ───────────────────────────────────────────────
check_engine_hardening() {
    local fixture="$TMP_ROOT/engine-hardening.mjs" rc
    command -v node >/dev/null 2>&1 || { fail "node not installed"; return 1; }
    cat >"$fixture" <<'JS'
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createPluginSandbox, removePluginSandbox } from "FILE_FAKE_PLUGIN";
import { BOOKKEEPING_STATUS_FORM } from "FILE_CORE";

let failures = 0;
function verify(condition, message) {
  if (!condition) {
    console.error("FAIL " + message);
    failures += 1;
  } else {
    console.log("PASS " + message);
  }
}

// ':' and ';' split: the recommended git form must remain ONE command. The
// pathspecs that start with ':!' are single-quoted so neither ':' nor ';' can
// become a shell operator, and there is no unquoted ';' at all.
const form = BOOKKEEPING_STATUS_FORM;
const unquoted = form.replace(/'[^']*'/g, "X");
verify(!form.includes(";"), "status form contains no ';'");
verify(!/[;&|<>`$]/.test(unquoted), "status form has no unquoted shell metacharacter");
verify(!unquoted.includes(":"), "status form has no unquoted ':'");
verify((form.match(/':![^']*'/g) || []).length === 3, "status form carries 3 quoted pathspecs");
verify(form.split(";").filter((part) => part.trim() !== "").length === 1, "splitting on ';' yields one command");
verify(form.split(/\s+/)[0] === "git" && form.split(/\s+/)[1] === "status", "split keeps git status as the command");

// Engine hardening: importing verifier-engine.js publishes its test helpers.
// VS_HIDDEN_DIRS accepts a ':'/';' list on POSIX, so '/a:/b;/c' must split into 3.
try {
  await import("FILE_ENGINE");
} catch (error) {
  verify(false, "verifier-engine.js imports cleanly: " + (error && error.message ? error.message : error));
}
const engineHelpers = globalThis[Symbol.for("verifier-engine.testHelpers")];
verify(Boolean(engineHelpers && typeof engineHelpers.splitHiddenDirs === "function"), "verifier-engine exposes splitHiddenDirs");
if (engineHelpers && typeof engineHelpers.splitHiddenDirs === "function") {
  const parts = engineHelpers.splitHiddenDirs("/a:/b;/c");
  verify(parts.length === 3, "posix split of '/a:/b;/c' yields 3 entries (got " + parts.length + ")");
  verify(parts[0] === "/a" && parts[1] === "/b" && parts[2] === "/c", "posix split keeps /a /b /c in order");
}

// Ledger merge: two writers add disjoint events. mergeLedgerEvents must keep
// both writers' events (lost update count 0).
const sandbox = createPluginSandbox({ controller: "FILE_CONTROLLER", prefix: "ve-hardening-" });
try {
  await import(sandbox.pluginUrl);
  const helpers = globalThis[Symbol.for("verifier-loop-controller.testHelpers")];
  verify(Boolean(helpers && typeof helpers.mergeLedgerEvents === "function"), "mergeLedgerEvents helper is registered");
  const disk = [
    { at: "2026-01-01T00:00:00.000Z", type: "run.started", detail: null },
    { at: "2026-01-01T00:00:01.000Z", type: "work.done", detail: null },
  ];
  const incoming = [
    { at: "2026-01-01T00:00:00.000Z", type: "run.started", detail: null },
    { at: "2026-01-01T00:00:02.000Z", type: "verify.pass", detail: null },
  ];
  const merged = helpers.mergeLedgerEvents(disk, incoming);
  const types = merged.map((event) => event.type);
  verify(types.includes("work.done") && types.includes("verify.pass"), "concurrent merge keeps both writers (lost updates 0)");
  verify(merged.length === 3, "merged event count is 3");
} finally {
  removePluginSandbox(sandbox);
}
process.exit(failures === 0 ? 0 : 1);
JS
    sed -i \
        -e "s#FILE_FAKE_PLUGIN#$(printf '%s' "file://$REPO_ROOT/tests/verifier-loop-v3/fake-plugin.mjs")#" \
        -e "s#FILE_CORE#$(printf '%s' "file://$REPO_ROOT/.opencode/plugins/verifier-engine/core.mjs")#" \
        -e "s#FILE_ENGINE#$(printf '%s' "file://$REPO_ROOT/.opencode/plugins/verifier-engine.js")#" \
        -e "s#FILE_CONTROLLER#$(printf '%s' "$REPO_ROOT/.opencode/plugins/verifier-loop-controller.js")#" \
        "$fixture"
    if ! ( cd "$REPO_ROOT" && timeout 120 node "$fixture" ); then return 1; fi
    printf 'OK: command split safe, splitHiddenDirs posix 3/3, ledger lost updates 0\n'
}

# ── dispatch ───────────────────────────────────────────────────────
main() {
    local name
    if [[ $# -ne 1 ]]; then
        usage >&2
        exit 2
    fi
    case "$1" in
        --list)
            printf '%s\n' "${SUBCOMMANDS[@]}"
            exit 0
            ;;
        -h|--help)
            usage
            exit 0
            ;;
    esac
    name="$1"
    case "$name" in
        static) check static check_static ;;
        pairing) check pairing check_pairing ;;
        plugin-gate) check plugin-gate check_plugin_gate ;;
        global-plugins) check global-plugins check_global_plugins ;;
        config) check config check_config ;;
        xdg-refs) check xdg-refs check_xdg_refs ;;
        harness-static) check harness-static check_harness_static ;;
        e2e-portable) check e2e-portable check_e2e_portable ;;
        supervisor-static) check supervisor-static check_supervisor_static ;;
        docs) check docs check_docs ;;
        help-static) check help-static check_help_static ;;
        global-runtime) check global-runtime check_global_runtime ;;
        arch-both) check arch-both check_arch_both ;;
        diagnose-clean) check diagnose-clean check_diagnose_clean ;;
        sandbox-onboarding) check sandbox-onboarding check_sandbox_onboarding ;;
        user-smoke) check user-smoke check_user_smoke ;;
        behavior-e2e) check behavior-e2e check_behavior_e2e ;;
        idempotent) check idempotent check_idempotent ;;
        engine-hardening) check engine-hardening check_engine_hardening ;;
        *)
            printf 'unknown subcommand: %s\n' "$name" >&2
            usage >&2
            exit 2
            ;;
    esac
}

main "$@"
