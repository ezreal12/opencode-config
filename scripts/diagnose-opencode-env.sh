#!/usr/bin/env bash
# scripts/diagnose-opencode-env.sh
# ────────────────────────────────────────────────────────────────────
# Verify OpenCode environment state from a foreign working directory.
# Linux/Ubuntu port of scripts/diagnose-opencode-env.ps1.
#
# Why this exists:
#   Previously, when diagnosing "why isn't /conductor working?", an LLM
#   agent reached the wrong conclusion twice by misreading a 700-line
#   `opencode debug config` dump. The fix is to take the human (and the
#   LLM) out of the loop: this script extracts the truth into a small,
#   machine-readable JSON blob so callers can reason about it directly.
#
# What it checks (read-only, no config changes):
#   1. plugin list                (does "oh-my-openagent" exist?)
#   2. tools.task_* / tools.teammate (are team_* tools registered?)
#   3. team_mode.enabled in ~/.omo/omo.jsonc   (user config)
#   4. team_mode.enabled in <project>/.omo/omo.jsonc   (project override, if any)
#   5. defaults: default_agent, model
#   6. .omo/teams/<name>/config.json  (is a team spec available?)
#   7. permissions.task allowlist   (which subagents can be called?)
#   8. mnm-force plugin source / registration / git hooks / settings hooks
#
# Usage:
#   scripts/diagnose-opencode-env.sh                          # print JSON to stdout
#   scripts/diagnose-opencode-env.sh --output-path foo.json   # also save to file
#   scripts/diagnose-opencode-env.sh --team-name my-team      # check a specific team spec
#   scripts/diagnose-opencode-env.sh --cwd /path/to/dir       # simulate from another dir
#
# Exit codes:
#   0  - all checks OK
#   1  - at least one CRITICAL check failed (e.g. plugin missing)
#   2  - one or more WARNING-level issues (e.g. team_mode off but plugin on)
#
# JSON schema (stable; consumer code can rely on it). Same shape as the
# .ps1 output; one additive key `platform` (see the note in the report).
#   {
#     "schema_version": "1.0",
#     "checked_at": "<ISO-8601 UTC>",
#     "cwd": "<path>",
#     "global_opencode_config": { "path": "...", "exists": true },
#     "global_omo_config":      { "path": "...", "exists": true, "team_mode_present": true,
#                                 "team_mode_enabled": true },
#     "project_omo_config":     { "path": "...", "exists": false, ... },
#     "opencode_debug":         { "ran": true, "error": null, "plugins_loaded": [...],
#                                 "tools_task_enabled": false, "tools_teammate_enabled": false,
#                                 "default_agent": "OpenCode-Builder", "model": "(unset)",
#                                 "permission_task_allow": ["verifier", ...] },
#     "team_spec":              { "name": "adversarial-team", "project_path": "...",
#                                 "user_path": "...", "project_exists": true, ... },
#     "checks":                 [ { "id": "...", "severity": "critical", "pass": true, "detail": "..." } ],
#     "platform":               { "os": "linux", "kernel": "...", "arch": "...", "shell": "bash ...",
#                                 "windows_only": { "powershell_version": null, "windows_registry": null,
#                                                   "where_exe": null, "windows_defender": null,
#                                                   "not_applicable_on_linux": true } }
#   }

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="diagnose-opencode-env"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

OUTPUT_PATH=""
TEAM_NAME="adversarial-team"
CWD_OVERRIDE=""

usage() {
    cat <<'EOF'
Usage: scripts/diagnose-opencode-env.sh [--output-path FILE] [--team-name NAME] [--cwd DIR]

Print a JSON snapshot of OpenCode environment facts (read-only).
  --output-path FILE  also write the JSON to FILE (no trailing newline, like the .ps1)
  --team-name NAME    team spec to check (default: adversarial-team)
  --cwd DIR           simulate running from DIR (project root for omo/team checks)
  -h, --help          show this help

Exit codes: 0 all OK, 1 critical check failed, 2 warning-level issue only.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --output-path)
            [[ $# -ge 2 ]] || die "--output-path requires a value"
            OUTPUT_PATH="$2"; shift 2 ;;
        --team-name)
            [[ $# -ge 2 ]] || die "--team-name requires a value"
            TEAM_NAME="$2"; shift 2 ;;
        --cwd)
            [[ $# -ge 2 ]] || die "--cwd requires a value"
            CWD_OVERRIDE="$2"; shift 2 ;;
        -h|--help)
            usage; exit 0 ;;
        *)
            usage >&2
            die "unknown option: $1" ;;
    esac
done

# bool <command...> → prints "true" when the command succeeds, otherwise "false".
bool() {
    if "$@"; then echo true; else echo false; fi
}

# ────────────────────────────────────────────────────────────────────
# Paths. Windows $env:USERPROFILE → $HOME; backslash paths → slash paths.
# ────────────────────────────────────────────────────────────────────

USER_HOME="${HOME:?HOME is not set}"
USER_OPENCODE_CONFIG="$(opencode_config_dir)/opencode.jsonc"
USER_OMO_DIR="$USER_HOME/.omo"
USER_OMO_CONFIG="$USER_OMO_DIR/omo.jsonc"

# Default project root = repo root containing scripts/ (REPO_ROOT from common.sh).
PROJECT_ROOT="${CWD_OVERRIDE:-$REPO_ROOT}"
PROJECT_OMO_CONFIG="$PROJECT_ROOT/.omo/omo.jsonc"
PROJECT_TEAM_SPEC="$PROJECT_ROOT/.omo/teams/$TEAM_NAME/config.json"
USER_TEAM_SPEC="$USER_OMO_DIR/teams/$TEAM_NAME/config.json"

# ────────────────────────────────────────────────────────────────────
# Run `opencode debug config` and keep the dump (combined stdout+stderr).
# The dump is parsed by the python block below; the file is removed on exit.
# ────────────────────────────────────────────────────────────────────

DEBUG_RAW="$(mktemp)"
trap 'rm -f "$DEBUG_RAW"' EXIT

RAN_DEBUG=false
DEBUG_ERROR=""
if ! command -v opencode >/dev/null 2>&1; then
    DEBUG_ERROR="opencode not found on PATH"
elif [[ ! -d "$PROJECT_ROOT" ]]; then
    DEBUG_ERROR="project root not found: $PROJECT_ROOT"
else
    debug_exit=0
    # Run from the project root (Push-Location in the .ps1). stdin is closed so the
    # command cannot block on a prompt; timeout guards against a hung CLI.
    (cd "$PROJECT_ROOT" && timeout 120 opencode debug config </dev/null >"$DEBUG_RAW" 2>&1) || debug_exit=$?
    if [[ $debug_exit -eq 0 ]]; then
        RAN_DEBUG=true
    elif [[ $debug_exit -eq 124 ]]; then
        DEBUG_ERROR="opencode debug config timed out after 120s"
    else
        DEBUG_ERROR="opencode debug config exited with code $debug_exit (output $(wc -c <"$DEBUG_RAW" | tr -d ' ') bytes)"
    fi
fi

# ────────────────────────────────────────────────────────────────────
# Shell-only probes (file existence, git, grep). Content parsing is in python.
# ────────────────────────────────────────────────────────────────────

MNM_PLUGIN_EXISTS=$(bool test -e "$REPO_ROOT/.opencode/plugins/mnm-force/index.js")

# Case-insensitive, like the .ps1's -match.
MNM_IN_CONFIG=false
if [[ -f "$REPO_ROOT/opencode.jsonc" ]] && grep -vE '^[[:space:]]*//' "$REPO_ROOT/opencode.jsonc" | grep -qiF 'mnm-force'; then
    MNM_IN_CONFIG=true
fi

# mnm source lives under $env:USERPROFILE\.make-no-mistakes on Windows.
MNM_SOURCE_EXISTS=$(bool test -e "$USER_HOME/.make-no-mistakes/skills/make-no-mistakes/scripts/mnm_start.sh")

GIT_HOOKS_PATH=""
if [[ -e "$REPO_ROOT/.git" ]]; then
    GIT_HOOKS_PATH="$(timeout 10 git -C "$REPO_ROOT" config --get core.hooksPath </dev/null 2>/dev/null || true)"
fi

MNM_HOOK_WIRED=false
CLAUDE_SETTINGS="$USER_HOME/.claude/settings.json"
if [[ -f "$CLAUDE_SETTINGS" ]] \
    && grep -qiF 'pretooluse-protect.sh' "$CLAUDE_SETTINGS" \
    && grep -qiF 'stop-loop.sh' "$CLAUDE_SETTINGS"; then
    MNM_HOOK_WIRED=true
fi

# ────────────────────────────────────────────────────────────────────
# Parse the dump, team_mode, team specs; build checks; emit JSON.
# Exit code is computed in python with the same rules as the .ps1.
# ────────────────────────────────────────────────────────────────────

export DIAG_CALLER_CWD="$PWD"
export DIAG_RAN_DEBUG="$RAN_DEBUG"
export DIAG_DEBUG_ERROR="$DEBUG_ERROR"
export DIAG_DEBUG_FILE="$DEBUG_RAW"
export DIAG_TEAM_NAME="$TEAM_NAME"
export DIAG_USER_OPENCODE_CONFIG="$USER_OPENCODE_CONFIG"
export DIAG_USER_OMO_CONFIG="$USER_OMO_CONFIG"
export DIAG_PROJECT_ROOT="$PROJECT_ROOT"
export DIAG_PROJECT_OMO_CONFIG="$PROJECT_OMO_CONFIG"
export DIAG_PROJECT_TEAM_SPEC="$PROJECT_TEAM_SPEC"
export DIAG_USER_TEAM_SPEC="$USER_TEAM_SPEC"
export DIAG_REPO_ROOT="$REPO_ROOT"
export DIAG_MNM_PLUGIN_EXISTS="$MNM_PLUGIN_EXISTS"
export DIAG_MNM_IN_CONFIG="$MNM_IN_CONFIG"
export DIAG_MNM_SOURCE_EXISTS="$MNM_SOURCE_EXISTS"
export DIAG_GIT_HOOKS_PATH="$GIT_HOOKS_PATH"
export DIAG_MNM_HOOK_WIRED="$MNM_HOOK_WIRED"
export DIAG_OUTPUT_PATH="$OUTPUT_PATH"
export DIAG_BASH_VERSION="${BASH_VERSION%%(*}"
export DIAG_BASH_VERSION="${DIAG_BASH_VERSION%" "}"

rc=0
python3 -I - <<'PY' || rc=$?
import json
import os
import re
import sys
from datetime import datetime, timezone

E = os.environ


def env_bool(name):
    return E.get(name, "") == "true"


def read_text(path):
    with open(path, encoding="utf-8", errors="replace", newline="") as f:
        return f.read()


def read_jsonc_value(path, key):
    """Port of Read-JsoncValue: raw text of the FIRST `"key": <value>` in a jsonc file, or None."""
    if not os.path.isfile(path):
        return None
    content = read_text(path)
    m = re.search(r'"' + re.escape(key) + r'"\s*:\s*', content)
    if not m:
        return None
    start = m.end()
    depth = 0
    in_string = False
    escape_next = False
    for i in range(start, len(content)):
        c = content[i]
        if escape_next:
            escape_next = False
            continue
        if c == "\\":
            escape_next = True
            continue
        if c == '"':
            in_string = not in_string
            continue
        if not in_string:
            if c in "{[":
                depth += 1
            elif c in "}]":
                depth -= 1
                if depth < 0:
                    return content[start:i + 1]
            if depth == 0 and c == ",":
                return content[start:i].strip()
    return content[start:].strip()


def get_dump_string(content, key):
    """Port of Get-DumpString: unescaped-raw value of a single-line string key, or None."""
    m = re.search(r'"' + re.escape(key) + r'"\s*:\s*"((?:\\.|[^"\\])*)"', content)
    return m.group(1) if m else None


def get_dump_string_array(content, key):
    """Port of Get-DumpStringArray: string items of the first `"key": [ ... ]`."""
    m = re.search(r'"' + re.escape(key) + r'"\s*:\s*\[', content)
    if not m:
        return []
    start = m.end() - 1  # position of '['
    depth = 0
    in_string = False
    escape_next = False
    for i in range(start, len(content)):
        c = content[i]
        if escape_next:
            escape_next = False
            continue
        if c == "\\":
            escape_next = True
            continue
        if c == '"':
            in_string = not in_string
            continue
        if not in_string:
            if c == "[":
                depth += 1
            elif c == "]":
                depth -= 1
                if depth == 0:
                    arr = content[start + 1:i]
                    return [x.strip('"') for x in re.findall(r'"(?:\\.|[^"\\])*"', arr)]
    return []


def test_omo_team_mode(path):
    """Port of Test-OmoTeamMode."""
    if not os.path.isfile(path):
        return {"exists": False, "present": False, "enabled": None}
    raw = read_jsonc_value(path, "team_mode")
    if raw is None:
        return {"exists": True, "present": False, "enabled": None}
    enabled = None
    m = re.search(r'"enabled"\s*:\s*(true|false)', raw)
    if m:
        enabled = m.group(1) == "true"
    return {"exists": True, "present": True, "enabled": enabled}


def get_team_spec_info(path):
    """Port of Get-TeamSpecInfo. Comments are stripped before json.loads."""
    if not os.path.isfile(path):
        return {"exists": False, "valid_json": False, "member_count": 0, "bytes": 0}
    size = os.path.getsize(path)
    content = read_text(path)
    try:
        clean = re.sub(r"(?m)^\s*//.*$", "", content)
        clean = re.sub(r"/\*.*?\*/", "", clean, flags=re.S)
        obj = json.loads(clean)
        count = 0
        if isinstance(obj, dict) and "members" in obj:
            members = obj["members"]
            # PowerShell @(x).Count: list -> length, any other value -> 1.
            count = len(members) if isinstance(members, list) else 1
        return {"exists": True, "valid_json": True, "member_count": count, "bytes": size}
    except ValueError as e:
        return {"exists": True, "valid_json": False, "member_count": 0, "bytes": size,
                "parse_error": str(e)}


# ── opencode debug dump ──────────────────────────────────────────────
ran = env_bool("DIAG_RAN_DEBUG")
plugins_registered = []
tools_task_enabled = False
tools_teammate_enabled = False
default_agent = None
model = None
permission_task_allow = []

if ran:
    debug_content = read_text(E["DIAG_DEBUG_FILE"])
    plugins_registered = get_dump_string_array(debug_content, "plugin")
    # [bool](string) in PowerShell: true only for a non-empty string.
    tools_task_enabled = bool(get_dump_string(debug_content, "task_*"))
    tools_block = re.search(r'"tools"\s*:\s*\{([^}]*)\}', debug_content)
    if tools_block:
        tb = tools_block.group(1)
        task_true = re.search(r'"task_\*"\s*:\s*true', tb) is not None
        task_false = re.search(r'"task_\*"\s*:\s*false', tb) is not None
        tools_task_enabled = True if task_true else (False if task_false else None)
        tm_true = re.search(r'"teammate"\s*:\s*true', tb) is not None
        tm_false = re.search(r'"teammate"\s*:\s*false', tb) is not None
        tools_teammate_enabled = True if tm_true else (False if tm_false else None)
    default_agent = get_dump_string(debug_content, "default_agent")
    model = get_dump_string(debug_content, "model")
    # PowerShell -match is case-insensitive.
    permission_task_allow = [
        x for x in get_dump_string_array(debug_content, "task")
        if re.fullmatch(r"[a-z_-]+", x, re.I) and len(x) <= 40
    ]

# ── omO team mode + team specs ───────────────────────────────────────
user_omo_team = test_omo_team_mode(E["DIAG_USER_OMO_CONFIG"])
project_omo_team = test_omo_team_mode(E["DIAG_PROJECT_OMO_CONFIG"])
project_team = get_team_spec_info(E["DIAG_PROJECT_TEAM_SPEC"])
user_team = get_team_spec_info(E["DIAG_USER_TEAM_SPEC"])

# ── checks (severity: critical | warning | info) ─────────────────────
checks = []


def add_check(check_id, severity, passed, detail):
    checks.append({"id": check_id, "severity": severity, "pass": bool(passed), "detail": detail})


# 1. oh-my-openagent plugin registered
plugin_in_global = any(p == "oh-my-openagent" or p.startswith("oh-my-openagent@") for p in plugins_registered)
add_check(
    "plugin.oh-my-openagent.loaded", "critical", plugin_in_global,
    "oh-my-openagent in loaded plugin list" if plugin_in_global else
    "oh-my-openagent NOT in loaded plugin list. OpenCode TUI cannot register omO agents or team_mode tools.",
)

# 2. team_mode enabled (project overrides user)
effective_team_mode = None
if project_omo_team["present"]:
    effective_team_mode = project_omo_team["enabled"]
elif user_omo_team["present"]:
    effective_team_mode = user_omo_team["enabled"]
if effective_team_mode is None:
    tm_detail = "team_mode key not set in any omO config (default false)"
elif effective_team_mode:
    tm_detail = "team_mode.enabled = true"
else:
    tm_detail = "team_mode.enabled = false. team_* tools will NOT be registered."
add_check("team_mode.enabled", "critical", effective_team_mode is True, tm_detail)

# 3. tools.task_* and tools.teammate in dump
if ran:
    if tools_task_enabled is None:
        d = "tools.task_* key absent from debug dump (not relevant to this OpenCode build)"
    elif tools_task_enabled:
        d = "task_* tools currently enabled in this session"
    else:
        d = ("task_* tools DISABLED in config dump — omO applyToolConfig sets tools.task_*=false by design; "
             "session tools come from omO permissions when team_mode.enabled = true")
    add_check("tools.task_*.enabled_in_session", "info", tools_task_enabled is True, d)

    if tools_teammate_enabled is None:
        d = "tools.teammate key absent (not relevant)"
    elif tools_teammate_enabled:
        d = "teammate tool currently enabled in this session"
    else:
        d = ("teammate tool DISABLED in config dump — omO applyToolConfig sets tools.teammate=false "
             "by design; session tools come from omO permissions when team_mode.enabled = true")
    add_check("tools.teammate.enabled_in_session", "info", tools_teammate_enabled is True, d)

# 4. team spec exists somewhere
team_anywhere = project_team["exists"] or user_team["exists"]
if project_team["exists"] and user_team["exists"]:
    d = "team spec present at BOTH project AND user locations (project wins, user copy is redundant)"
elif project_team["exists"]:
    d = "team spec present at PROJECT location only — works when cwd is inside project"
elif user_team["exists"]:
    d = "team spec present at USER location only — works from any cwd"
else:
    d = "team spec NOT FOUND at project or user location"
add_check("team_spec.available", "warning", team_anywhere, d)

# 5. team spec valid
if team_anywhere:
    valid_team = (project_team["valid_json"] and project_team["exists"]) or \
                 (user_team["valid_json"] and user_team["exists"])
    add_check("team_spec.valid_json", "warning", valid_team,
              "valid_json: project=%s user=%s" % (
                  str(project_team["valid_json"]).lower(), str(user_team["valid_json"]).lower()))

# 6. default_agent sanity (must not be the deprecated "build")
if ran and default_agent:
    add_check("default_agent.sensible", "info", default_agent != "build",
              "default_agent = %s (the string 'build' is rejected as 'is a subagent' after omO v4 installation)"
              % default_agent)

# 7. mnm-force plugin source (L1)
mnm_plugin_exists = env_bool("DIAG_MNM_PLUGIN_EXISTS")
add_check(
    "mnm_force.plugin_source_exists", "info", mnm_plugin_exists,
    "mnm-force L1 plugin source present at .opencode/plugins/mnm-force/ (old L1 gate)"
    if mnm_plugin_exists else
    "mnm-force L1 plugin source absent (removed 2026-10-04; enforcement is L4 omO claude_code.hooks).",
)
mnm_in_config = env_bool("DIAG_MNM_IN_CONFIG")
add_check(
    "mnm_force.registered_in_opencode_jsonc", "info", mnm_in_config,
    "opencode.jsonc plugin array contains mnm-force (old L1 gate)"
    if mnm_in_config else
    "opencode.jsonc plugin array has no mnm-force entry (L1 removed 2026-10-04).",
)

# 8. mnm source installation (L2)
mnm_source_exists = env_bool("DIAG_MNM_SOURCE_EXISTS")
mnm_root = os.path.join(E["HOME"], ".make-no-mistakes")
add_check(
    "mnm_force.source_installed", "warning", mnm_source_exists,
    "mnm source cloned at %s; verdict_state.py available to mnm-force plugin" % mnm_root
    if mnm_source_exists else
    "mnm source NOT INSTALLED at %s. Run scripts/install-mnm.sh. Plugin still runs but in gate_skip mode."
    % mnm_root,
)

# 9. core.hooksPath = .githooks (L3 OS backstop)
git_hooks_path = (E.get("DIAG_GIT_HOOKS_PATH") or "").strip()
if git_hooks_path == ".githooks":
    hooks_detail = "core.hooksPath = .githooks (L3 commit gate active)"
elif git_hooks_path == "":
    hooks_detail = "core.hooksPath unset; .githooks/pre-commit will NOT fire. Run scripts/install-mnm.sh step 5."
else:
    hooks_detail = ("core.hooksPath = '%s' (expected '.githooks'). Commit-time mnm gate may be skipped."
                    % git_hooks_path)
add_check("mnm_force.core_hooksPath", "warning", git_hooks_path == ".githooks", hooks_detail)

# 10. mnm PreToolUse/Stop in ~/.claude/settings.json (L4 hard deny)
mnm_hook_wired = env_bool("DIAG_MNM_HOOK_WIRED")
add_check(
    "mnm_force.settings_json_harddeny", "warning", mnm_hook_wired,
    "mnm PreToolUse + Stop hooks present in ~/.claude/settings.json (L4 hard tool-deny active)"
    if mnm_hook_wired else
    "mnm PreToolUse/Stop NOT wired in ~/.claude/settings.json. Run scripts/install-mnm.sh step 4 "
    "for hard tool-deny.",
)

# ── assemble ─────────────────────────────────────────────────────────
u = os.uname()
now = datetime.now(timezone.utc)
checked_at = now.strftime("%Y-%m-%dT%H:%M:%S.") + "%03dZ" % (now.microsecond // 1000)

diag = {
    "schema_version": "1.0",
    "checked_at": checked_at,
    "cwd": E["DIAG_CALLER_CWD"],
    "global_opencode_config": {
        "path": E["DIAG_USER_OPENCODE_CONFIG"],
        "exists": os.path.isfile(E["DIAG_USER_OPENCODE_CONFIG"]),
    },
    "global_omo_config": {
        "path": E["DIAG_USER_OMO_CONFIG"],
        "exists": user_omo_team["exists"],
        "team_mode_present": user_omo_team["present"],
        "team_mode_enabled": user_omo_team["enabled"],
    },
    "project_omo_config": {
        "path": E["DIAG_PROJECT_OMO_CONFIG"],
        "exists": project_omo_team["exists"],
        "team_mode_present": project_omo_team["present"],
        "team_mode_enabled": project_omo_team["enabled"],
        "team_spec_project_path": E["DIAG_PROJECT_TEAM_SPEC"],
        "team_spec_project_exists": project_team["exists"],
        "team_spec_project_valid_json": project_team["valid_json"],
        "team_spec_project_member_count": project_team["member_count"],
    },
    "opencode_debug": {
        "ran": ran,
        "error": E.get("DIAG_DEBUG_ERROR") or None,
        "plugins_loaded": plugins_registered,
        "tools_task_enabled": tools_task_enabled,
        "tools_teammate_enabled": tools_teammate_enabled,
        "default_agent": default_agent,
        "model": model,
        "permission_task_allow": permission_task_allow,
    },
    "team_spec": {
        "name": E["DIAG_TEAM_NAME"],
        "project_path": E["DIAG_PROJECT_TEAM_SPEC"],
        "user_path": E["DIAG_USER_TEAM_SPEC"],
        "project_exists": project_team["exists"],
        "user_exists": user_team["exists"],
        "project_valid_json": project_team["valid_json"],
        "user_valid_json": user_team["valid_json"],
        "project_member_count": project_team["member_count"],
        "user_member_count": user_team["member_count"],
    },
    "checks": checks,
    "platform": {
        "os": u.sysname.lower(),
        "kernel": u.release,
        "arch": u.machine,
        "shell": "bash " + E.get("DIAG_BASH_VERSION", "unknown"),
        "windows_only": {
            "powershell_version": None,
            "windows_registry": None,
            "where_exe": None,
            "windows_defender": None,
            "not_applicable_on_linux": True,
        },
    },
}

text = json.dumps(diag, indent=2, ensure_ascii=False)
output_path = E.get("DIAG_OUTPUT_PATH", "")
if output_path:
    with open(output_path, "w", encoding="utf-8", newline="\n") as f:
        f.write(text)
    print("Written: " + output_path)
else:
    print(text)

critical_fail = sum(1 for c in checks if c["severity"] == "critical" and not c["pass"])
warning_fail = sum(1 for c in checks if c["severity"] == "warning" and not c["pass"])
if critical_fail > 0:
    sys.exit(1)
if warning_fail > 0:
    sys.exit(2)
sys.exit(0)
PY

exit "$rc"
