#!/usr/bin/env bash
# tests/verifier-progress/run_e2e_vs.sh
#
# Ubuntu port of run_e2e_vs.ps1. Real Verifier-Sisyphus (V-S) E2E for the
# shared verifier-progress contract.
#
# What it proves:
#   - the Verifier-Sisyphus lead writes its [Cx]/[Wx] todowrite progress BEFORE
#     it starts the engine (which creates the first child work session)
#   - session_order.py accepts the DB for the vs track
#
# Write scope: .opencode/state/e2e-vs-<timestamp>/ (created here). The worker
# writes a.txt / b.txt there; this script writes evidence/ under the same scope.
#
# Process handling (bash equivalent of the ps1 Start-Process + process-tree kill):
#   `opencode run` is started with setsid in its own process group, stdin closed,
#   stdout/stderr redirected to files. A deadline loop enforces --timeout-sec.
#   On timeout the whole group is terminated (TERM, then KILL) and pkill -P
#   catches any child that escaped the group. An EXIT trap removes the scratch
#   dir and any surviving child.
#
# Usage:
#   ./tests/verifier-progress/run_e2e_vs.sh
#   ./tests/verifier-progress/run_e2e_vs.sh --timeout-sec 300
#
# The run command is fixed by the E2E spec and is executed from the repo root so
# the project config (.opencode/) loads. ASCII only.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

TIMEOUT_SEC=300
SESSION_ORDER=""

usage() {
    cat <<'EOF'
Usage: run_e2e_vs.sh [options]

  --timeout-sec <n>        Hard timeout for `opencode run` (default: 300).
  --session-order <path>   Path to session_order.py (default: next to this script).
  -h, --help               Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --timeout-sec) [[ $# -ge 2 ]] || { echo "--timeout-sec requires a value" >&2; exit 2; }; TIMEOUT_SEC="$2"; shift 2 ;;
        --session-order) [[ $# -ge 2 ]] || { echo "--session-order requires a value" >&2; exit 2; }; SESSION_ORDER="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done

if [[ -z "$SESSION_ORDER" ]]; then
    SESSION_ORDER="$SCRIPT_DIR/session_order.py"
fi

log() { printf '[vs-e2e] %s\n' "$*"; }

PYTHON="$(command -v python3 || true)"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
DB_PATH="$DATA_HOME/opencode/opencode.db"

STAMP="$(date +%Y%m%d-%H%M%S)"
SCOPE_REL=".opencode/state/e2e-vs-$STAMP"
SCOPE_ABS="$REPO_ROOT/$SCOPE_REL"
EVIDENCE_DIR="$SCOPE_ABS"

STDOUT_PATH="$EVIDENCE_DIR/stdout.txt"
STDERR_PATH="$EVIDENCE_DIR/stderr.txt"
CHECKER_PATH="$EVIDENCE_DIR/session_order.txt"
STDIN_PATH="$EVIDENCE_DIR/stdin.empty"
STDOUT_TAIL_PATH="$EVIDENCE_DIR/stdout.tail.txt"
STDERR_TAIL_PATH="$EVIDENCE_DIR/stderr.tail.txt"
RESULT_PATH="$EVIDENCE_DIR/result.json"
DB_HELPER="$EVIDENCE_DIR/find_session.py"

PROMPT="TASK: Create two files under $SCOPE_REL/ named a.txt and b.txt with the fixed text. COND: a.txt exists with the fixed text. COND: b.txt exists with the fixed text."
COMMAND_TEXT="opencode run --auto --agent Verifier-Sisyphus \"<prompt>\""

CHILD_PID=""
SCRATCH_DIR=""

# --- result state (exported to python3 for JSON, so quoting is never an issue)
R_OK=false
R_SESSION_ID=""
R_SESSION_SOURCE=""
R_CHECKER_EXIT=""
R_TIMED_OUT=false
R_PROCESS_STATE=""
R_PID=""
R_EXIT_CODE=""
R_STARTED_AT=""
R_FINISHED_AT=""
R_ERROR=""

iso_now() {
    python3 -c 'import datetime; print(datetime.datetime.now(datetime.timezone.utc).isoformat())'
}

kill_child_tree() {
    local pid="$1"
    if [[ -z "$pid" ]]; then
        return 0
    fi
    # A setsid leader has pgid == pid, so the negative pid targets the group.
    kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    pkill -P "$pid" 2>/dev/null || true
    local i
    for i in 1 2 3 4 5; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 1
    done
    kill -KILL -"$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
    pkill -KILL -P "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
}

cleanup() {
    local code=$?
    trap - EXIT INT TERM
    kill_child_tree "$CHILD_PID"
    if [[ -n "$SCRATCH_DIR" && -d "$SCRATCH_DIR" ]]; then
        rm -rf -- "$SCRATCH_DIR"
    fi
    exit "$code"
}
trap cleanup EXIT INT TERM

# write_result <path>  -- serialises the R_* state into JSON.
write_result() {
    local path="$1"
    R_STARTED_AT="$R_STARTED_AT" \
    R_FINISHED_AT="$R_FINISHED_AT" \
    R_SESSION_ID="$R_SESSION_ID" \
    R_SESSION_SOURCE="$R_SESSION_SOURCE" \
    R_CHECKER_EXIT="$R_CHECKER_EXIT" \
    R_TIMED_OUT="$R_TIMED_OUT" \
    R_PROCESS_STATE="$R_PROCESS_STATE" \
    R_PID="$R_PID" \
    R_EXIT_CODE="$R_EXIT_CODE" \
    R_ERROR="$R_ERROR" \
    R_OK="$R_OK" \
    SCOPE_REL="$SCOPE_REL" \
    EVIDENCE_DIR="$EVIDENCE_DIR" \
    PROMPT="$PROMPT" \
    COMMAND_TEXT="$COMMAND_TEXT" \
    STDOUT_PATH="$STDOUT_PATH" \
    STDERR_PATH="$STDERR_PATH" \
    STDIN_PATH="$STDIN_PATH" \
    STDOUT_TAIL_PATH="$STDOUT_TAIL_PATH" \
    STDERR_TAIL_PATH="$STDERR_TAIL_PATH" \
    CHECKER_PATH="$CHECKER_PATH" \
    python3 - "$path" <<'PY'
import json
import os
import sys

env = os.environ


def text(key):
    return env.get(key, "")


def optional(key):
    value = env.get(key, "")
    return None if value == "" else value


def flag(key):
    return env.get(key, "false") == "true"


def number(key):
    value = env.get(key, "")
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return value


def size(path):
    try:
        return os.path.getsize(path)
    except OSError:
        return None


doc = {
    "ok": flag("R_OK"),
    "session_id": optional("R_SESSION_ID"),
    "session_source": optional("R_SESSION_SOURCE"),
    "checker_exit": number("R_CHECKER_EXIT"),
    "timed_out": flag("R_TIMED_OUT"),
    "process_state": optional("R_PROCESS_STATE"),
    "pid": number("R_PID"),
    "exit_code": number("R_EXIT_CODE"),
    "scope": text("SCOPE_REL"),
    "evidence": text("EVIDENCE_DIR"),
    "prompt": text("PROMPT"),
    "command": text("COMMAND_TEXT"),
    "stdout": text("STDOUT_PATH"),
    "stderr": text("STDERR_PATH"),
    "stdin": text("STDIN_PATH"),
    "stdout_bytes": size(text("STDOUT_PATH")),
    "stderr_bytes": size(text("STDERR_PATH")),
    "stdout_tail_file": text("STDOUT_TAIL_PATH"),
    "stderr_tail_file": text("STDERR_TAIL_PATH"),
    "checker_out": text("CHECKER_PATH"),
    "started_at": optional("R_STARTED_AT"),
    "finished_at": optional("R_FINISHED_AT"),
    "error": optional("R_ERROR"),
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    handle.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
PY
}

# find_session.py (same query as the ps1 inline helper).
write_db_helper() {
    cat >"$DB_HELPER" <<'PY'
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
PY
}

main() {
    R_STARTED_AT="$(iso_now)"

    if [[ -z "$PYTHON" ]]; then
        R_ERROR="python3 not found on PATH"
        log "FAIL: $R_ERROR"
        return 1
    fi
    if [[ ! -f "$SESSION_ORDER" ]]; then
        R_ERROR="session_order.py not found at $SESSION_ORDER"
        log "FAIL: $R_ERROR"
        return 1
    fi
    if ! command -v opencode >/dev/null 2>&1; then
        R_ERROR="opencode not found on PATH"
        log "FAIL: $R_ERROR"
        return 1
    fi
    if [[ ! -f "$DB_PATH" ]]; then
        R_ERROR="OpenCode DB not found at $DB_PATH"
        log "FAIL: $R_ERROR"
        return 1
    fi

    SCRATCH_DIR="$(mktemp -d "${TMPDIR:-/tmp}/e2e-vs.XXXXXXXX")" || {
        R_ERROR="mktemp failed"
        log "FAIL: $R_ERROR"
        return 1
    }

    mkdir -p "$EVIDENCE_DIR"
    write_db_helper
    : >"$STDIN_PATH"
    printf '%s' "$PROMPT" >"$EVIDENCE_DIR/prompt.txt"
    printf '%s' "$COMMAND_TEXT" >"$EVIDENCE_DIR/command.txt"

    local start_ms
    start_ms="$(date +%s%3N)"

    log "Scope: $SCOPE_REL"
    log "Running Verifier-Sisyphus E2E (timeout ${TIMEOUT_SEC}s)..."

    if command -v setsid >/dev/null 2>&1; then
        setsid opencode run --auto --agent Verifier-Sisyphus "$PROMPT" \
            <"$STDIN_PATH" >"$STDOUT_PATH" 2>"$STDERR_PATH" &
    else
        opencode run --auto --agent Verifier-Sisyphus "$PROMPT" \
            <"$STDIN_PATH" >"$STDOUT_PATH" 2>"$STDERR_PATH" &
    fi
    CHILD_PID=$!
    R_PID="$CHILD_PID"
    log "Started opencode run pid=$CHILD_PID"

    local deadline now
    deadline=$(( $(date +%s) + TIMEOUT_SEC ))
    while kill -0 "$CHILD_PID" 2>/dev/null; do
        now="$(date +%s)"
        if (( now >= deadline )); then
            R_TIMED_OUT=true
            break
        fi
        sleep 1
    done

    if [[ "$R_TIMED_OUT" == true ]]; then
        R_PROCESS_STATE="timed_out_killed"
        kill_child_tree "$CHILD_PID"
        CHILD_PID=""
        log "opencode run timed out after ${TIMEOUT_SEC}s; killed the process tree" >&2
    else
        R_PROCESS_STATE="exited"
        local rc=0
        wait "$CHILD_PID" || rc=$?
        R_EXIT_CODE="$rc"
        CHILD_PID=""
        log "opencode run exited code=$rc"
    fi

    local out_bytes=0 err_bytes=0
    [[ -f "$STDOUT_PATH" ]] && out_bytes="$(wc -c <"$STDOUT_PATH" | tr -d ' ')"
    [[ -f "$STDERR_PATH" ]] && err_bytes="$(wc -c <"$STDERR_PATH" | tr -d ' ')"
    log "stdout (${out_bytes} bytes): $STDOUT_PATH"
    log "stderr (${err_bytes} bytes): $STDERR_PATH"

    # Tails go to plain .tail.txt files, never into result.json.
    tail -n 50 -- "$STDOUT_PATH" >"$STDOUT_TAIL_PATH" 2>/dev/null || : >"$STDOUT_TAIL_PATH"
    tail -n 50 -- "$STDERR_PATH" >"$STDERR_TAIL_PATH" 2>/dev/null || : >"$STDERR_TAIL_PATH"

    if [[ "$R_TIMED_OUT" == true ]]; then
        log "Last 50 stdout lines:" >&2
        sed 's/^/  /' "$STDOUT_TAIL_PATH" >&2
        log "Last 50 stderr lines:" >&2
        sed 's/^/  /' "$STDERR_TAIL_PATH" >&2
    fi

    # ---- resolve session id ----
    log "Resolving Verifier-Sisyphus session id..."
    local combined sid sid_source candidate
    combined=""
    [[ -f "$STDOUT_PATH" ]] && combined="$(cat "$STDOUT_PATH")"
    [[ -f "$STDERR_PATH" ]] && combined+=$'\n'"$(cat "$STDERR_PATH")"
    sid="$(printf '%s' "$combined" | grep -oE 'ses_[A-Za-z0-9]+' | head -n1 || true)"
    sid_source=""
    if [[ -n "$sid" ]]; then
        sid_source="stdout"
    fi

    if [[ -z "$sid" ]]; then
        candidate="$("$PYTHON" "$DB_HELPER" "$DB_PATH" "$REPO_ROOT" "$start_ms" 2>&1)"
        if [[ $? -eq 0 && -n "$candidate" ]]; then
            sid="$candidate"
            sid_source="db"
        fi
    fi

    if [[ -z "$sid" ]]; then
        candidate="$("$PYTHON" "$SESSION_ORDER" --find-newest --cwd "$REPO_ROOT" --since-ms "$start_ms" --agent Verifier-Sisyphus 2>&1)"
        if [[ $? -eq 0 && -n "$candidate" ]]; then
            sid="$candidate"
            sid_source="db-find-newest"
        fi
    fi

    if [[ -z "$sid" ]]; then
        R_ERROR="could not resolve the new Verifier-Sisyphus session id (timed_out=$R_TIMED_OUT)"
        log "FAIL: $R_ERROR"
        return 1
    fi
    R_SESSION_ID="$sid"
    R_SESSION_SOURCE="$sid_source"
    log "Session: $sid (source=$sid_source)"

    # ---- run the contract checker ----
    log "session_order.py $sid --track vs"
    "$PYTHON" "$SESSION_ORDER" "$sid" --track vs >"$CHECKER_PATH" 2>&1
    local checker_exit=$?
    R_CHECKER_EXIT="$checker_exit"

    if [[ "$R_TIMED_OUT" != true && "$checker_exit" -eq 0 ]]; then
        R_OK=true
    fi

    R_FINISHED_AT="$(iso_now)"
    write_result "$RESULT_PATH"

    cat "$CHECKER_PATH"
    if [[ "$R_OK" == true ]]; then
        log "PASS: vs progress contract holds for $sid"
        return 0
    fi
    log "FAIL: checker exit $checker_exit (timed_out=$R_TIMED_OUT)"
    return 1
}

main
rc=$?
if [[ -z "$R_FINISHED_AT" ]]; then
    R_FINISHED_AT="$(iso_now)"
fi
mkdir -p "$EVIDENCE_DIR"
write_result "$RESULT_PATH"
log "Evidence: $EVIDENCE_DIR"
exit "$rc"
