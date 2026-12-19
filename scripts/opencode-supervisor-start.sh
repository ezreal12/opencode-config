#!/usr/bin/env bash
# scripts/opencode-supervisor-start.sh
# Detached launcher for opencode-supervisor.sh (port of opencode-supervisor-start.ps1).
#
# Starts the supervisor as a detached process (new session via setsid, stdin from
# /dev/null, stdout/stderr redirected to log files under STATE_DIR), writes the
# supervisor PID to <STATE_DIR>/supervisor.pid, prints the PID and returns immediately.
#
# The supervisor independently redirects its child (opencode) to
# opencode.stdout.log / opencode.stderr.log, so no child stdout/stderr is inherited
# or queued through this launcher.
#
# # Stop (Linux):
#   opencode-supervisor-start.sh --project-dir <dir> stop
#   SIGTERM to the supervisor (identity-checked via supervisor.pid), 15 s to exit, then
#   SIGKILL. The supervisor stops its opencode child group on TERM; if it was killed, the
#   group recorded in child.env is ended by opencode-crash-cleanup.sh --orphans-only.
#
# Usage:
#   opencode-supervisor-start.sh --project-dir <dir> [--spec-path <file>] [--log-dir <dir>]
#   opencode-supervisor-start.sh --project-dir <dir> stop

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="opencode-supervisor-start"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: opencode-supervisor-start.sh --project-dir <dir> [options]

  --project-dir <dir>   Project root (required). STATE_DIR is <dir>/.opencode/state/supervisor.
  --spec-path <file>    Path to session.json. Default: <STATE_DIR>/session.json.
  --log-dir <dir>       Directory for supervisor.out.log / supervisor.err.log.
                        Default: STATE_DIR. The PID file always lives in STATE_DIR.
  stop | --stop         Stop the running supervisor and its opencode child group.
  -h, --help            Show this help.
EOF
}

PROJECT_DIR=""
SPEC_PATH=""
LOG_DIR=""
STOP_MODE=false

while [[ $# -gt 0 ]]; do
    case "$1" in
        --project-dir) [[ $# -ge 2 ]] || die "--project-dir requires a value"; PROJECT_DIR="$2"; shift 2 ;;
        --spec-path) [[ $# -ge 2 ]] || die "--spec-path requires a value"; SPEC_PATH="$2"; shift 2 ;;
        --log-dir) [[ $# -ge 2 ]] || die "--log-dir requires a value"; LOG_DIR="$2"; shift 2 ;;
        stop|--stop) STOP_MODE=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown option: $1" ;;
    esac
done

if [[ -z "$PROJECT_DIR" ]]; then
    usage >&2
    die "--project-dir is required"
fi

STATE_DIR="$PROJECT_DIR/.opencode/state/supervisor"
mkdir -p -- "$STATE_DIR"

if [[ -z "$SPEC_PATH" ]]; then
    SPEC_PATH="$STATE_DIR/session.json"
fi
if [[ -z "$LOG_DIR" ]]; then
    LOG_DIR="$STATE_DIR"
fi
mkdir -p -- "$LOG_DIR"

SUPERVISOR="$SCRIPT_DIR/opencode-supervisor.sh"
if [[ ! -f "$SUPERVISOR" ]]; then
    die "supervisor script not found: $SUPERVISOR"
fi

OUT_LOG="$LOG_DIR/supervisor.out.log"
ERR_LOG="$LOG_DIR/supervisor.err.log"
PID_FILE="$STATE_DIR/supervisor.pid"

# pid_live PID — exists and is not a zombie.
pid_live() {
    local st
    [[ -r "/proc/$1/stat" ]] || return 1
    st="$(sed -e 's/^.*) //' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f1)"
    [[ -n "$st" && "$st" != Z && "$st" != X ]]
}

# stop_supervisor — TERM the supervisor (only if its cmdline is opencode-supervisor.sh),
# wait up to 15 s, SIGKILL if still alive, then end the recorded child group.
stop_supervisor() {
    local pid="" i rc=0 cleanup="$SCRIPT_DIR/opencode-crash-cleanup.sh"
    if [[ -f "$PID_FILE" ]]; then
        pid="$(tr -cd '0-9' < "$PID_FILE")"
    fi
    if [[ -n "$pid" ]] && pid_live "$pid" && tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null | grep -Fq 'opencode-supervisor.sh'; then
        echo "stopping supervisor pid=$pid (SIGTERM)"
        kill -TERM "$pid" 2>/dev/null || true
        for (( i = 0; i < 75; i++ )); do
            if ! pid_live "$pid"; then break; fi
            sleep 0.2
        done
        if pid_live "$pid"; then
            log_warn "supervisor pid=$pid still alive after 15 s; sending SIGKILL"
            kill -KILL "$pid" 2>/dev/null || true
            sleep 0.5
        fi
        echo "supervisor pid=$pid stopped"
    else
        echo "supervisor not running (pid file: ${pid:-none})"
    fi
    rm -f -- "$PID_FILE"

    if [[ -n "$pid" && -f "$STATE_DIR/child.env" && -f "$cleanup" ]]; then
        timeout --kill-after=5 60 bash "$cleanup" --orphans-only --dead-pid "$pid" \
            --project-dir "$PROJECT_DIR" --state-dir "$STATE_DIR" --json-only </dev/null >/dev/null 2>&1 || rc=$?
        echo "recorded child group cleanup rc=$rc (0 = none left, 2 = survivors)"
    fi
}

if [[ "$STOP_MODE" == true ]]; then
    stop_supervisor
    exit 0
fi

# Fail-closed: PHASE3 continue needs a real session id. When session.json has none,
# resolve the newest opencode session for this project and write it back. If no session
# exists, refuse to start instead of guessing.
if [[ -f "$SPEC_PATH" ]]; then
    spec_sid="$(SPEC_PATH="$SPEC_PATH" python3 -I -c '
import json, os, sys
path = os.environ["SPEC_PATH"]
try:
    with open(path, encoding="utf-8-sig") as f:
        obj = json.load(f)
except (OSError, ValueError):
    sys.exit(3)
if not isinstance(obj, dict):
    sys.exit(3)
sys.stdout.write(str(obj.get("sessionId") or ""))
' 2>/dev/null || true)"
    if [[ -z "$spec_sid" ]]; then
        # argv (-s/--session) is authoritative; only fall back to the newest session.
        spec_argv_sid="$(SPEC_PATH="$SPEC_PATH" python3 -I -c '
import json, os
try:
    obj = json.load(open(os.environ["SPEC_PATH"], encoding="utf-8-sig"))
except Exception:
    raise SystemExit(0)
argv = obj.get("argv") if isinstance(obj, dict) else None
if isinstance(argv, list):
    for i, a in enumerate(argv[:-1]):
        if a in ("-s", "--session"):
            print(argv[i + 1]); break
' 2>/dev/null || true)"
        if [[ -n "$spec_argv_sid" ]]; then
            resolved_sid="$spec_argv_sid"
        else
            resolved_sid="$(timeout --kill-after=5 90 bash "$SUPERVISOR" --project-dir "$PROJECT_DIR" --spec-path "$SPEC_PATH" --resolve-session-id </dev/null 2>/dev/null | tr -d '[:space:]' || true)"
        fi
        if [[ -z "$resolved_sid" ]]; then
            log_err "session.json has no sessionId and no opencode session was found for $PROJECT_DIR."
            log_err "Refusing to start (fail-closed): PHASE3 cannot resume an unnamed session."
            log_err "Create a session first: (cd $PROJECT_DIR && opencode run --auto 'hi'), or set \"sessionId\" in $SPEC_PATH, then retry."
            exit 1
        fi
        if SPEC_PATH="$SPEC_PATH" SESS_ID="$resolved_sid" python3 -I -c '
import json, os
path = os.environ["SPEC_PATH"]
sid = os.environ["SESS_ID"]
with open(path, encoding="utf-8-sig") as f:
    obj = json.load(f)
obj["sessionId"] = sid
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp, path)
' 2>/dev/null; then
            echo "sessionId resolved: $resolved_sid"
        else
            log_err "found session $resolved_sid but could not write it to $SPEC_PATH (fail-closed)"
            exit 1
        fi
    fi
fi

# nohup + setsid: survive terminal hang-up and run in a new session. The exec chain
# keeps $! equal to the supervisor's own PID. stdin is /dev/null so nothing blocks.
nohup setsid bash "$SUPERVISOR" --project-dir "$PROJECT_DIR" --spec-path "$SPEC_PATH" \
    </dev/null >>"$OUT_LOG" 2>>"$ERR_LOG" &
child_pid=$!
disown "$child_pid" 2>/dev/null || true

printf '%s' "$child_pid" > "$PID_FILE"

# Return immediately (AGENTS.md section 10). A bad session spec makes the
# supervisor exit on its own; check $ERR_LOG / supervisor.log in that case.
printf '%s\n' "$child_pid"
