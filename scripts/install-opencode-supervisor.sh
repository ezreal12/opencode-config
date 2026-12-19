#!/usr/bin/env bash
# scripts/install-opencode-supervisor.sh
# Idempotently install the OpenCode supervisor for a project directory
# (port of install-opencode-supervisor.ps1).
#
# Prepares (but never starts) the supervisor stack:
#   1. Verify the expected scripts exist and report any missing.
#   2. Create STATE_DIR.
#   3. Write session.json ONLY when it does not already exist. The argv is derived from
#      the command line of a running opencode process matched on --project-dir when one
#      is found, otherwise from --argv. An existing session.json is never overwritten
#      without --force.
#   4. Install two systemd --user units (the Windows Scheduled Tasks equivalent):
#        opencode-supervisor-<leaf>.service   at login   -> opencode-supervisor.sh
#        opencode-housekeeping-daily.timer    daily 03:30 -> opencode-housekeeping.sh --what-if
#      They are written but NOT enabled. Enable them with the commands printed at the end.
#   5. Print a summary.
#
# Nothing is started by this script. The housekeeping task always runs with --what-if
# (report only, never deletes).
#
# Usage:
#   install-opencode-supervisor.sh --project-dir <dir> [--spec-path <file>] [--argv TOKEN]...
#                                  [--state-dir <dir>] [--opencode-exe <path>] [--force]
#                                  [--required-scripts a.sh,b.sh] [--dry-run]

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="install-opencode-supervisor"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: install-opencode-supervisor.sh --project-dir <dir> [options]

  --project-dir <dir>        Project whose opencode sessions the supervisor manages (required).
  --spec-path <file>         Optional spec document. Copied to STATE_DIR/spec.md only when that
                             copy does not already exist.
  --state-dir <dir>          State directory. Default: <project-dir>/.opencode/state/supervisor.
  --argv TOKEN               Fallback argv for session.json when no running opencode process
                             matches --project-dir. Repeat the flag once per token.
                             Default when nothing matches: --auto -c
  --opencode-exe <path>      opencode executable recorded in session.json.
  --required-scripts LIST    Comma-separated script names expected next to this installer.
  --force                    Allow session.json to be rewritten and existing copy targets replaced.
  --dry-run                  Print the planned actions and change nothing.
  -h, --help                 Show this help.
EOF
}

PROJECT_DIR=""
SPEC_PATH=""
STATE_DIR=""
OPENCODE_EXE=""
FORCE=false
DRY_RUN=false
ARGV_TOKENS=()
REQUIRED_SCRIPTS=(
    opencode-supervisor.sh
    opencode-supervisor-start.sh
    opencode-crash-cleanup.sh
    opencode-continue.sh
    opencode-housekeeping.sh
    install-opencode-supervisor.sh
    verify-opencode-supervisor.sh
)
ISSUES=()

write_step() { printf '[step] %s\n' "$*"; }
write_plan() { printf '[DRYRUN] %s\n' "$*"; }
write_warn() { printf '[WARN] %s\n' "$*"; }

while [[ $# -gt 0 ]]; do
    case "$1" in
        --project-dir) [[ $# -ge 2 ]] || die "--project-dir requires a value"; PROJECT_DIR="$2"; shift 2 ;;
        --spec-path) [[ $# -ge 2 ]] || die "--spec-path requires a value"; SPEC_PATH="$2"; shift 2 ;;
        --state-dir) [[ $# -ge 2 ]] || die "--state-dir requires a value"; STATE_DIR="$2"; shift 2 ;;
        --argv) [[ $# -ge 2 ]] || die "--argv requires a value"; ARGV_TOKENS+=("$2"); shift 2 ;;
        --opencode-exe) [[ $# -ge 2 ]] || die "--opencode-exe requires a value"; OPENCODE_EXE="$2"; shift 2 ;;
        --required-scripts)
            [[ $# -ge 2 ]] || die "--required-scripts requires a value"
            IFS=',' read -r -a REQUIRED_SCRIPTS <<<"$2"
            shift 2 ;;
        --force) FORCE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
done

if [[ -z "$PROJECT_DIR" ]]; then
    usage >&2
    die "--project-dir is required (no default: the Windows default path does not exist on this machine)"
fi
PROJECT_DIR="${PROJECT_DIR%/}"

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
if [[ -z "$STATE_DIR" ]]; then
    STATE_DIR="$PROJECT_DIR/.opencode/state/supervisor"
fi
if [[ -z "$OPENCODE_EXE" ]]; then
    OPENCODE_EXE="$(command -v opencode 2>/dev/null || true)"
    if [[ -z "$OPENCODE_EXE" ]]; then
        OPENCODE_EXE="$HOME/.opencode/bin/opencode"
    fi
fi

LEAF_NAME="$(basename -- "$PROJECT_DIR")"
# systemd unit names: keep only [A-Za-z0-9_.-].
LEAF_SAFE="$(printf '%s' "$LEAF_NAME" | tr -c 'A-Za-z0-9_.-' '-')"
SESSION_JSON="$STATE_DIR/session.json"
SUPERVISOR_SH="$SCRIPT_DIR/opencode-supervisor.sh"
HOUSEKEEPING_SH="$SCRIPT_DIR/opencode-housekeeping.sh"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
UNIT_SUPERVISOR="opencode-supervisor-$LEAF_SAFE.service"
UNIT_HK_SERVICE="opencode-housekeeping-daily.service"
UNIT_HK_TIMER="opencode-housekeeping-daily.timer"
SESSION_HOST="$(hostname 2>/dev/null || echo unknown)"
SESSION_USER="${USER:-$(id -un)}"

echo '=========================================================='
echo ' opencode supervisor installer'
echo '=========================================================='
echo "project dir  $PROJECT_DIR"
echo "leaf name    $LEAF_NAME"
echo "script root  $SCRIPT_DIR"
echo "state dir    $STATE_DIR"
echo "session json $SESSION_JSON"
echo "unit dir     $UNIT_DIR"
echo "dry run      $DRY_RUN"
echo "force        $FORCE"
echo ''

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

# find_running_opencode <project_dir>
# Sets FOUND_PID and FOUND_ARGV (exact argv from /proc) for the first process named
# `opencode` whose argv mentions the project dir. Read-only.
find_running_opencode() {
    local needle="${1%/}" pid
    FOUND_PID=""
    FOUND_ARGV=()
    local pids
    pids="$(pgrep -x opencode 2>/dev/null || true)"
    for pid in $pids; do
        [[ -r "/proc/$pid/cmdline" ]] || continue
        local -a argv=()
        mapfile -d '' -t argv <"/proc/$pid/cmdline" || continue
        local joined="${argv[*]}"
        if [[ "$joined" == *"$needle"* ]]; then
            FOUND_PID="$pid"
            FOUND_ARGV=("${argv[@]}")
            return 0
        fi
    done
    return 1
}

# resolve_install_session_id — newest root session of PROJECT_DIR, via the supervisor's own
# resolver (opencode session list, bounded). Empty when none exists yet.
resolve_install_session_id() {
    timeout --kill-after=5 90 bash "$SUPERVISOR_SH" --project-dir "$PROJECT_DIR" --resolve-session-id \
        </dev/null 2>/dev/null || true
}

# Sets only the sessionId field of an existing session.json (atomic replace).
IFS= read -r -d '' PY_SET_SESSION_ID <<'PYEOF' || true
import json, os, sys
path = sys.argv[1]
with open(path, encoding="utf-8-sig") as f:
    obj = json.load(f)
if not isinstance(obj, dict):
    sys.exit("session spec is not a JSON object: " + path)
obj["sessionId"] = os.environ["SESS_ID"]
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp, path)
PYEOF

# write_session_json <source> [source_pid] [source_cmdline]; argv from DERIVED_ARGV.
# Writes every field opencode-supervisor.sh reads (cwd, mode, auto, sessionId, argv).
write_session_json() {
    local source="$1" src_pid="${2:-}" src_cmd="${3:-}" mode="tui" auto="false" tok sid
    for tok in "${DERIVED_ARGV[@]}"; do
        if [[ "$tok" == run ]]; then mode="run"; fi
        if [[ "$tok" == --auto ]]; then auto="true"; fi
    done
    sid="$(resolve_install_session_id)"
    printf '%s\0' "${DERIVED_ARGV[@]}" | \
        SESS_PATH="$SESSION_JSON" \
        SESS_PROJECT_DIR="$PROJECT_DIR" \
        SESS_OPENCODE_EXE="$OPENCODE_EXE" \
        SESS_SOURCE="$source" \
        SESS_MODE="$mode" \
        SESS_AUTO="$auto" \
        SESS_SESSION_ID="$sid" \
        SESS_HOST="$SESSION_HOST" \
        SESS_USER="$SESSION_USER" \
        SESS_SOURCE_PID="$src_pid" \
        SESS_SOURCE_CMDLINE="$src_cmd" \
        python3 -I -c "$PY_SESSION"
}

# write_unit <path> <content>; honours --dry-run.
write_unit() {
    local path="$1" content="$2"
    if [[ "$DRY_RUN" == true ]]; then
        write_plan "write $path"
        return 0
    fi
    mkdir -p -- "$(dirname "$path")"
    printf '%s\n' "$content" > "$path"
}

# systemd_quote <word>: always double-quote for ExecStart= with \ and " escaped.
systemd_quote() {
    local w="$1"
    w="${w//\\/\\\\}"
    w="${w//\"/\\\"}"
    printf '"%s"' "$w"
}

IFS= read -r -d '' PY_SESSION <<'PYEOF' || true
import datetime, json, os, sys
raw = sys.stdin.buffer.read().decode("utf-8", "replace")
argv = raw.split("\0")[:-1] if raw else []
e = os.environ
obj = {
    "version": 1,
    # Fields read by opencode-supervisor.sh (read_spec): cwd, mode, auto, sessionId, argv.
    "cwd": e["SESS_PROJECT_DIR"],
    "mode": e.get("SESS_MODE", "tui"),
    "auto": e.get("SESS_AUTO", "false") == "true",
    "sessionId": e.get("SESS_SESSION_ID", ""),
    "project_dir": e["SESS_PROJECT_DIR"],
    "opencode_exe": e["SESS_OPENCODE_EXE"],
    "argv": argv,
    "source": e["SESS_SOURCE"],
    "created_at": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "host": e["SESS_HOST"],
    "user": e["SESS_USER"],
}
if e.get("SESS_SOURCE_PID"):
    obj["source_pid"] = int(e["SESS_SOURCE_PID"])
    obj["source_cmdline"] = e.get("SESS_SOURCE_CMDLINE", "")
with open(e["SESS_PATH"], "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False, indent=2)
    f.write("\n")
PYEOF

# ---------------------------------------------------------------------------
# Step 1 - verify expected scripts
# ---------------------------------------------------------------------------
write_step "1/5 verify ${#REQUIRED_SCRIPTS[@]} expected script(s)"
MISSING=()
for name in "${REQUIRED_SCRIPTS[@]}"; do
    if [[ -f "$SCRIPT_DIR/$name" ]]; then
        echo "   present  $name"
    else
        echo "   MISSING  $name"
        MISSING+=("$name")
    fi
done

if (( ${#MISSING[@]} > 0 )); then
    write_warn "${#MISSING[@]} of ${#REQUIRED_SCRIPTS[@]} expected script(s) missing: ${MISSING[*]}"
    ISSUES+=("missing scripts: ${MISSING[*]}")
else
    echo "   all ${#REQUIRED_SCRIPTS[@]} script(s) present"
fi

# Discovery line: show what actually exists so a different naming scheme is still visible.
shopt -s nullglob
discovered=("$SCRIPT_DIR"/*opencode*.sh)
shopt -u nullglob
if (( ${#discovered[@]} > 0 )); then
    names=()
    for p in "${discovered[@]}"; do names+=("$(basename -- "$p")"); done
    echo "   discovered ${#names[@]} opencode-*.sh in script root: ${names[*]}"
else
    echo '   no opencode-*.sh files discovered in script root'
fi

if (( ${#MISSING[@]} > 0 )); then
    echo '   hint: pass --required-scripts to match this installation'"'"'s script names'
fi

if [[ ! -e "$OPENCODE_EXE" ]]; then
    write_warn "opencode executable not found: $OPENCODE_EXE"
    ISSUES+=("opencode exe missing: $OPENCODE_EXE")
fi

SPEC_COPY_PATH=""
if [[ -n "$SPEC_PATH" ]]; then
    if [[ -e "$SPEC_PATH" ]]; then
        SPEC_COPY_PATH="$STATE_DIR/spec.md"
        echo "   spec      $SPEC_PATH"
    else
        write_warn "spec path does not exist: $SPEC_PATH"
        ISSUES+=("spec path missing: $SPEC_PATH")
    fi
fi

# ---------------------------------------------------------------------------
# Step 2 - STATE_DIR
# ---------------------------------------------------------------------------
write_step "2/5 ensure state dir $STATE_DIR"
if [[ -d "$STATE_DIR" ]]; then
    echo '   already exists'
elif [[ "$DRY_RUN" == true ]]; then
    write_plan "create directory $STATE_DIR"
else
    if mkdir -p -- "$STATE_DIR"; then
        echo '   created'
    else
        write_warn "could not create state dir: $STATE_DIR"
        ISSUES+=("state dir creation failed: $STATE_DIR")
    fi
fi

# ---------------------------------------------------------------------------
# Step 3 - session.json (never overwritten without --force)
# ---------------------------------------------------------------------------
write_step "3/5 session.json -> $SESSION_JSON"

if [[ -e "$SESSION_JSON" && "$FORCE" != true ]]; then
    echo '   already exists; leaving untouched (pass --force to rewrite)'
    # An older file may lack sessionId: fill only that field, and only when a session exists.
    if [[ "$DRY_RUN" != true ]]; then
        cur_sid="$(python3 -I -c 'import json, sys
o = json.load(open(sys.argv[1], encoding="utf-8-sig"))
print(o.get("sessionId") or "" if isinstance(o, dict) else "")' "$SESSION_JSON" 2>/dev/null || true)"
        if [[ -z "$cur_sid" ]]; then
            cur_sid="$(resolve_install_session_id)"
            if [[ -n "$cur_sid" ]] && SESS_ID="$cur_sid" python3 -I -c "$PY_SET_SESSION_ID" "$SESSION_JSON"; then
                echo "   sessionId filled: $cur_sid"
            else
                echo '   sessionId not filled (no session for this project yet; the supervisor fills it at the first crash)'
            fi
        fi
    fi
else
    DERIVED_ARGV=()
    if find_running_opencode "$PROJECT_DIR"; then
        if (( ${#FOUND_ARGV[@]} > 1 )); then
            DERIVED_ARGV=("${FOUND_ARGV[@]:1}")
        fi
        SOURCE='running-process'
        echo "   derived argv from running pid $FOUND_PID"
        SRC_PID="$FOUND_PID"
        SRC_CMD="${FOUND_ARGV[*]}"
    else
        SRC_PID=""
        SRC_CMD=""
        if (( ${#ARGV_TOKENS[@]} > 0 )); then
            DERIVED_ARGV=("${ARGV_TOKENS[@]}")
            SOURCE='parameter'
            echo '   derived argv from --argv parameter'
        else
            SOURCE='default'
            DERIVED_ARGV=(--auto -c)
            write_warn '   no running process matched and --argv empty; using default argv --auto -c'
        fi
    fi

    echo "   argv      ${DERIVED_ARGV[*]}"

    if [[ "$DRY_RUN" == true ]]; then
        write_plan "write $SESSION_JSON"
        echo "   --- would write (source=$SOURCE) ---"
        echo "   | argv: ${DERIVED_ARGV[*]}"
        echo '   --- end ---'
    else
        if write_session_json "$SOURCE" "$SRC_PID" "$SRC_CMD"; then
            echo '   written'
        else
            write_warn "could not write session.json: $SESSION_JSON"
            ISSUES+=("session.json write failed: $SESSION_JSON")
        fi
    fi
fi

# optional spec copy, never overwriting unless --force
if [[ -n "$SPEC_COPY_PATH" ]]; then
    if [[ -e "$SPEC_COPY_PATH" ]]; then
        if [[ "$FORCE" == true ]]; then
            echo "   spec copy exists; --force would replace $SPEC_COPY_PATH"
        else
            echo "   spec copy already present: $SPEC_COPY_PATH"
        fi
    fi
    if [[ "$DRY_RUN" == true ]]; then
        write_plan "copy $SPEC_PATH -> $SPEC_COPY_PATH"
    elif [[ ! -e "$SPEC_COPY_PATH" || "$FORCE" == true ]]; then
        if cp -- "$SPEC_PATH" "$SPEC_COPY_PATH"; then
            echo "   spec copied to $SPEC_COPY_PATH"
        else
            write_warn "spec copy failed: $SPEC_PATH"
            ISSUES+=("spec copy failed: $SPEC_PATH")
        fi
    fi
fi

# ---------------------------------------------------------------------------
# Step 4 - systemd user units (Scheduled Tasks equivalent)
# ---------------------------------------------------------------------------
write_step '4/5 systemd --user units'

if [[ ! -f "$SUPERVISOR_SH" ]]; then
    write_warn "supervisor script missing, unit would be useless: $SUPERVISOR_SH"
    ISSUES+=("supervisor script missing: $SUPERVISOR_SH")
fi

# Supervisor: runs the watchdog at login. The Windows task omitted -ProjectDir, which
# made it fail under -NonInteractive; the unit passes it explicitly.
# --spec-path is always explicit: the supervisor has no --state-dir option.
SUP_EXEC="/bin/bash $(systemd_quote "$SUPERVISOR_SH") --project-dir $(systemd_quote "$PROJECT_DIR") --spec-path $(systemd_quote "$SESSION_JSON")"
UNIT_SUPERVISOR_BODY="[Unit]
Description=opencode supervisor for $LEAF_NAME (crash recovery watchdog)

[Service]
Type=simple
WorkingDirectory=$SCRIPT_DIR
ExecStart=$SUP_EXEC
Restart=no

[Install]
WantedBy=default.target"

UNIT_HK_SERVICE_BODY="[Unit]
Description=Daily opencode housekeeping report (--what-if, read-only)

[Service]
Type=oneshot
WorkingDirectory=$SCRIPT_DIR
ExecStart=/bin/bash $(systemd_quote "$HOUSEKEEPING_SH") --what-if"

UNIT_HK_TIMER_BODY="[Unit]
Description=Daily opencode housekeeping report at 03:30 (read-only)

[Timer]
OnCalendar=*-*-* 03:30:00
Persistent=true
Unit=$UNIT_HK_SERVICE

[Install]
WantedBy=timers.target"

write_unit "$UNIT_DIR/$UNIT_SUPERVISOR" "$UNIT_SUPERVISOR_BODY"
echo "   unit      $UNIT_DIR/$UNIT_SUPERVISOR"
write_unit "$UNIT_DIR/$UNIT_HK_SERVICE" "$UNIT_HK_SERVICE_BODY"
echo "   unit      $UNIT_DIR/$UNIT_HK_SERVICE"
write_unit "$UNIT_DIR/$UNIT_HK_TIMER" "$UNIT_HK_TIMER_BODY"
echo "   unit      $UNIT_DIR/$UNIT_HK_TIMER"

if ! command -v systemctl >/dev/null 2>&1; then
    write_warn 'systemctl not found; units were written but cannot be enabled here'
    ISSUES+=('systemctl not available: units not enabled')
fi

# ---------------------------------------------------------------------------
# Step 5 - summary
# ---------------------------------------------------------------------------
write_step '5/5 summary'
echo ''
echo '--- summary ---'
echo "project dir        $PROJECT_DIR"
echo "state dir          $STATE_DIR"
echo "state dir exists   $([[ -d "$STATE_DIR" ]] && echo true || echo false)"
echo "session.json       $([[ -e "$SESSION_JSON" ]] && echo present || echo absent)"
echo "supervisor unit    $UNIT_SUPERVISOR"
echo "housekeeping unit  $UNIT_HK_TIMER"
echo "dry run            $DRY_RUN"
echo "missing scripts    ${#MISSING[@]}"
echo "issues             ${#ISSUES[@]}"
for issue in "${ISSUES[@]+"${ISSUES[@]}"}"; do
    echo "  - $issue"
done
echo ''
echo 'Nothing was started. Enable the units to run them at login and daily at 03:30:'
echo '  systemctl --user daemon-reload'
echo "  systemctl --user enable $UNIT_SUPERVISOR $UNIT_HK_TIMER"
echo 'Housekeeping runs with --what-if, so it only reports and never deletes.'
echo 'User units start only while the user session exists; use loginctl enable-linger for headless boxes.'

if [[ "$DRY_RUN" == true ]]; then
    echo ''
    echo 'DRY RUN: no files were written and no units were installed.'
fi

exit 0
