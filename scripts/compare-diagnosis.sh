#!/usr/bin/env bash
# scripts/compare-diagnosis.sh
# ────────────────────────────────────────────────────────────────────
# Diff two diagnosis snapshots produced by diagnose-opencode-env.sh.
# Linux/Ubuntu port of scripts/compare-diagnosis.ps1.
#
# Why this exists:
#   On 2026-09-21, the same wrong diagnosis was repeated twice. The fix is
#   not to forbid repeating diagnoses — sometimes the second one is correct
#   and the first was wrong. The fix is to make any difference EXPLICIT so
#   a reader (or the next LLM session) can immediately see whether the
#   environment state changed or the agent simply re-affirmed its first
#   answer with new confidence.
#
# Usage:
#   scripts/compare-diagnosis.sh --left prev.json --right latest.json
#   scripts/compare-diagnosis.sh                     # uses .opencode/state/diagnosis/{prev,latest}.json
#   scripts/compare-diagnosis.sh --markdown          # single Markdown block suitable for pasting into a chat
#
# Exit codes:
#   0  - no structural diffs; values are identical (always 0 with --markdown, as in the .ps1)
#   1  - one or more values changed (worth reading)
#   2  - schema_version mismatch (one snapshot is incompatible)
#   3  - file missing / parse error

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="compare-diagnosis"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

STATE_DIR="$REPO_ROOT/.opencode/state/diagnosis"
LEFT="$STATE_DIR/prev.json"
RIGHT="$STATE_DIR/latest.json"
MARKDOWN=false

usage() {
    cat <<'EOF'
Usage: scripts/compare-diagnosis.sh [--left FILE] [--right FILE] [--markdown]

Diff two snapshots from scripts/diagnose-opencode-env.sh.
  --left FILE    older snapshot (default: .opencode/state/diagnosis/prev.json)
  --right FILE   newer snapshot (default: .opencode/state/diagnosis/latest.json)
  --markdown     print a Markdown table instead of the plain listing
  -h, --help     show this help

Exit codes: 0 no diffs (or --markdown), 1 values changed, 2 schema_version mismatch, 3 missing/parse error.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --left)
            [[ $# -ge 2 ]] || die "--left requires a value"
            LEFT="$2"; shift 2 ;;
        --right)
            [[ $# -ge 2 ]] || die "--right requires a value"
            RIGHT="$2"; shift 2 ;;
        --markdown)
            MARKDOWN=true; shift ;;
        -h|--help)
            usage; exit 0 ;;
        *)
            usage >&2
            die "unknown option: $1" ;;
    esac
done

if [[ ! -f "$LEFT" ]]; then
    log_err "Left snapshot not found: $LEFT"
    exit 3
fi
if [[ ! -f "$RIGHT" ]]; then
    log_err "Right snapshot not found: $RIGHT"
    exit 3
fi

export CMP_LEFT="$LEFT" CMP_RIGHT="$RIGHT" CMP_MARKDOWN="$MARKDOWN"

rc=0
python3 -I - <<'PY' || rc=$?
import json
import os
import sys

E = os.environ
LEFT = E["CMP_LEFT"]
RIGHT = E["CMP_RIGHT"]
MARKDOWN = E["CMP_MARKDOWN"] == "true"


def load(path):
    try:
        with open(path, encoding="utf-8", errors="replace") as f:
            obj = json.load(f)
    except (OSError, ValueError) as e:
        sys.stderr.write("Failed to parse %s : %s\n" % (path, e))
        sys.exit(3)
    if not isinstance(obj, dict):
        sys.stderr.write("Failed to parse %s : top-level JSON value is not an object\n" % path)
        sys.exit(3)
    return obj


left_obj = load(LEFT)
right_obj = load(RIGHT)

# Schema gate
if left_obj.get("schema_version") != right_obj.get("schema_version"):
    print("[schema_version] differs: left=%s, right=%s — outputs are not directly comparable"
          % (left_obj.get("schema_version"), right_obj.get("schema_version")))
    sys.exit(2)


def dig(obj, *keys):
    cur = obj
    for k in keys:
        if not isinstance(cur, dict):
            return None
        cur = cur.get(k)
    return cur


def joined(obj, *keys):
    """PowerShell `(<value> -join ",")`: null -> ""."""
    v = dig(obj, *keys)
    if v is None:
        return ""
    if isinstance(v, list):
        return ",".join(str(x) for x in v)
    return str(v)


diffs = []


def add_diff(path, l, r):
    # PowerShell: skip only when both sides are $null; otherwise record when -eq fails.
    if l is None and r is None:
        return
    if l != r:
        diffs.append((path, l, r))


# High-impact keys (trivial `cwd` diffs are not listed)
add_diff("opencode_debug.ran", dig(left_obj, "opencode_debug", "ran"), dig(right_obj, "opencode_debug", "ran"))
add_diff("opencode_debug.plugins_loaded", joined(left_obj, "opencode_debug", "plugins_loaded"),
         joined(right_obj, "opencode_debug", "plugins_loaded"))
add_diff("opencode_debug.tools_task_enabled", dig(left_obj, "opencode_debug", "tools_task_enabled"),
         dig(right_obj, "opencode_debug", "tools_task_enabled"))
add_diff("opencode_debug.tools_teammate_enabled", dig(left_obj, "opencode_debug", "tools_teammate_enabled"),
         dig(right_obj, "opencode_debug", "tools_teammate_enabled"))
add_diff("opencode_debug.default_agent", dig(left_obj, "opencode_debug", "default_agent"),
         dig(right_obj, "opencode_debug", "default_agent"))
add_diff("opencode_debug.model", dig(left_obj, "opencode_debug", "model"),
         dig(right_obj, "opencode_debug", "model"))
add_diff("opencode_debug.permission_task_allow", joined(left_obj, "opencode_debug", "permission_task_allow"),
         joined(right_obj, "opencode_debug", "permission_task_allow"))
add_diff("global_omo_config.team_mode_enabled", dig(left_obj, "global_omo_config", "team_mode_enabled"),
         dig(right_obj, "global_omo_config", "team_mode_enabled"))
add_diff("project_omo_config.exists", dig(left_obj, "project_omo_config", "exists"),
         dig(right_obj, "project_omo_config", "exists"))
add_diff("team_spec.project_exists", dig(left_obj, "team_spec", "project_exists"),
         dig(right_obj, "team_spec", "project_exists"))
add_diff("team_spec.user_exists", dig(left_obj, "team_spec", "user_exists"),
         dig(right_obj, "team_spec", "user_exists"))


# Check-level diffs: id -> pass, diff only id+pass
def checks_map(obj):
    m = {}
    for c in dig(obj, "checks") or []:
        if isinstance(c, dict):
            m[c.get("id")] = c.get("pass")
    return m


left_checks = checks_map(left_obj)
right_checks = checks_map(right_obj)


def label(v):
    if v is True:
        return "PASS"
    if v is False:
        return "FAIL"
    return "ABSENT"


for cid in sorted(set(left_checks) | set(right_checks), key=lambda x: str(x)):
    l = left_checks.get(cid)
    r = right_checks.get(cid)
    if l != r:
        diffs.append(("check.%s" % cid, label(l), label(r)))


def cell(v):
    if v is None:
        return ""
    if isinstance(v, bool):
        return "True" if v else "False"  # PowerShell casing ($true -> "True")
    return str(v)


# Render
if MARKDOWN:
    print("| Field | Left | Right |")
    print("|---|---|---|")
    for path, l, r in diffs:
        print("| %s | %s | %s |" % (path, cell(l), cell(r)))
    if not diffs:
        print("(no differences)")
    sys.exit(0)  # the .ps1 exits 0 in Markdown mode even when diffs exist

if not diffs:
    print("No structural differences between the two snapshots.")
    sys.exit(0)

print("")
print("Differences (%d):" % len(diffs))
print("")
for path, l, r in diffs:
    print("  %s" % path)
    print("    left = %s" % cell(l))
    print("    right = %s" % cell(r))
print("")
sys.exit(1)
PY

exit "$rc"
