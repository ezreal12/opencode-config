#!/usr/bin/env bash
# scripts/opencode-supervisor.sh
# External supervisor for OpenCode (port of opencode-supervisor.ps1).
#
# Launches the argv recorded in session.json, and when the process crashes runs a
# bounded recovery cycle:
#     PHASE1 (cleanup) -> backoff -> PHASE2 (relaunch same argv) -> PHASE3 (continue)
#
# A run is classified abnormal (recovery triggered) when any of these hold:
#   - the process exit code is unreadable                    -> reason=unknown_exit
#   - the exit code is nonzero                               -> reason=nonzero_exit
#   - stdout or stderr matches the crash signature regex     -> reason=crash_signature
#   - exit code is 0 but the process lived < 5 seconds       -> reason=short_lived
#     (TUI argv exits 0 immediately when stdin is at EOF)
# Only (exit 0 AND lifetime >= 5s AND clean output) is reason=clean_exit.
#
# External tooling only:
#   - This script NEVER patches OpenCode source or the opencode binary.
#   - This script NEVER performs destructive maintenance itself. Cleanup is
#     delegated to opencode-crash-cleanup.sh when it exists; otherwise a
#     conservative inline fallback only archives the stderr log (no VACUUM, no
#     session deletion, no killing of unrelated/live processes).
#
# Ordering guarantee: cleanup finishes BEFORE the relaunched process is spawned
# (PHASE1_END is written before PHASE2_START, and the spawn happens after it).
#
# Linux differences from the PowerShell original:
#   - Child stdout/stderr are redirected straight to the log files (no async copy).
#   - Child stdin: "closed" = /dev/null (run mode, sees EOF); "held" = a FIFO whose
#     write end this supervisor keeps open (TUI mode, never sees EOF).
#   - Helper scripts are run with bash and a hard timeout (timeout(1)).
#
# Usage:
#   opencode-supervisor.sh --project-dir <dir> [--spec-path <file>] [--max-restarts N] [--dry-run]
#   opencode-supervisor.sh --project-dir <dir> --resolve-session-id
#
# Process group (Linux): the child is started under setsid, so PGID == child PID. The
# PID, PGID and start time are recorded in <STATE_DIR>/child.env. On TERM/INT/HUP the
# whole group gets SIGTERM, a 5 s grace, then SIGKILL. opencode-crash-cleanup.sh and
# opencode-supervisor-start.sh stop use the same record after this process is gone.
#
# Session id: sessionId is taken from `opencode session list --format json` (newest root
# session of --project-dir) at crash time, before PHASE3, and written to session.json.

set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="opencode-supervisor"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: opencode-supervisor.sh --project-dir <dir> [options]

  --project-dir <dir>   Project root (required). STATE_DIR is <dir>/.opencode/state/supervisor.
  --spec-path <file>    Path to session.json. Default: <STATE_DIR>/session.json.
  --max-restarts N      Consecutive-crash threshold. Default 5.
  --dry-run             Print the resolved argv and planned phase sequence, then exit
                        without spawning any process and without writing state/log files.
  --resolve-session-id  Print the newest root session id for --project-dir and exit.
  -h, --help            Show this help.
EOF
}

# ---------------------------------------------------------------------------
# Paths (contract)
# ---------------------------------------------------------------------------
PROJECT_DIR=""
SPEC_PATH=""
MAX_RESTARTS=5
DRY_RUN_MODE=false
RESOLVE_ONLY=false

# Crash stderr signature (matched case-insensitively).
CRASH_PATTERN='Bun has crashed|Segmentation fault|panic\('

STOP_LOGGED=false
LAST_ERROR=""

# Child process-group state (see header). RUN_PGID=0 means "no group of our own".
RUN_PID=0
RUN_PGID=0
RUN_START=""
CHILD_ACTIVE=false
CHILD_ENV=""
SUP_START=""
STOP_GRACE_TICKS=25   # 25 x 0.2 s = 5 s grace after SIGTERM before SIGKILL

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------
fail() {
    LAST_ERROR="$*"
    log_err "$*"
    exit 1
}

# On any non-zero exit without a STOP token, record STOP supervisor_error (mirrors
# the PowerShell try/catch). Dry run never writes state or logs.
on_exit() {
    local rc=$?
    if (( rc != 0 )) && [[ "$STOP_LOGGED" != true ]] && [[ "$DRY_RUN_MODE" != true ]] && [[ -n "${LOG_PATH:-}" ]]; then
        local err="${LAST_ERROR:-exit status $rc}"
        write_sup_log STOP "reason=supervisor_error" "error=$err" || true
    fi
    if [[ "$CHILD_ACTIVE" == true ]]; then
        stop_child_group || true
    fi
    exit "$rc"
}

iso_now() {
    date -Iseconds
}

ensure_state_dir() {
    mkdir -p -- "$STATE_DIR"
}

# write_sup_log <TOKEN> [key=value ...]
# Appends "<iso8601> <TOKEN> [k=v k=v]" to supervisor.log (UTF-8, no BOM).
write_sup_log() {
    local token="$1"; shift
    ensure_state_dir
    local line body="" sep="" kv
    line="$(iso_now) $token"
    if (( $# > 0 )); then
        for kv in "$@"; do
            body+="${sep}${kv//$'\n'/ }"
            sep=" "
        done
        line+=" [$body]"
    fi
    if [[ "$token" == STOP ]]; then
        STOP_LOGGED=true
    fi
    if ! printf '%s\n' "$line" >>"$LOG_PATH"; then
        log_warn "supervisor.log write failed"
    fi
}

# file_tail_text <path> — last 4096 bytes of a file, or empty.
file_tail_text() {
    local path="$1"
    if [[ -n "$path" && -f "$path" ]]; then
        tail -c 4096 -- "$path" 2>/dev/null || true
    fi
}

# proc_field PID N — /proc/<pid>/stat field N (1-based, proc(5) numbering). Empty if gone.
proc_field() {
    local p="$1" n="$2"
    [[ -r "/proc/$p/stat" ]] || return 0
    # Fields after "pid (comm)" start at field 3, so field N is remainder field N-2.
    sed -e 's/^.*) //' "/proc/$p/stat" 2>/dev/null | awk -v n="$n" '{ print $(n - 2) }' || true
}

proc_starttime() { proc_field "$1" 22; }
proc_pgid() { proc_field "$1" 5; }

# proc_alive PID — pid exists and is not a zombie.
proc_alive() {
    local st
    [[ -r "/proc/$1/stat" ]] || return 1
    st="$(proc_field "$1" 3)"
    [[ -n "$st" && "$st" != Z && "$st" != X ]]
}

# group_live_members PGID — pids of non-zombie processes whose process group is PGID.
group_live_members() {
    ps -eo pid=,pgid=,stat= 2>/dev/null | awk -v g="$1" '$2 == g && $3 !~ /^[ZX]/ { print $1 }' || true
}

# child_tree_alive — the child group (or the bare child when no group) still has live members.
child_tree_alive() {
    if (( RUN_PGID > 1 )); then
        [[ -n "$(group_live_members "$RUN_PGID")" ]]
    else
        proc_alive "$RUN_PID"
    fi
}

# write_child_env <state> — atomic record of the child for other tools (see header).
write_child_env() {
    local state="$1" tmp
    [[ -n "$CHILD_ENV" ]] || return 0
    ensure_state_dir
    tmp="$CHILD_ENV.tmp.$$"
    {
        printf 'schema=opencode-supervisor/child@1\n'
        printf 'supervisor_pid=%s\n' "$$"
        printf 'supervisor_start=%s\n' "$SUP_START"
        printf 'child_pid=%s\n' "$RUN_PID"
        printf 'child_pgid=%s\n' "$RUN_PGID"
        printf 'child_start=%s\n' "$RUN_START"
        printf 'child_marker=%s\n' "$RESOLVED_EXE"
        printf 'child_state=%s\n' "$state"
        printf 'updated=%s\n' "$(iso_now)"
    } >"$tmp"
    if ! mv -f -- "$tmp" "$CHILD_ENV"; then
        log_warn "child.env write failed: $CHILD_ENV"
    fi
}

# stop_child_group — SIGTERM the child group, wait the grace period, SIGKILL survivors.
stop_child_group() {
    local i
    (( RUN_PID > 1 )) || return 0
    # Direct children can leave the child's process group (setsid). Sweep them too so a
    # re-grouped helper does not survive the stop. The group kill below still covers the
    # normal case where PGID == child PID.
    if command -v pkill >/dev/null 2>&1; then
        pkill -TERM -P "$RUN_PID" 2>/dev/null || true
    fi
    if (( RUN_PGID > 1 )); then
        kill -TERM -- "-$RUN_PGID" 2>/dev/null || true
    else
        kill -TERM "$RUN_PID" 2>/dev/null || true
    fi
    for (( i = 0; i < STOP_GRACE_TICKS; i++ )); do
        if ! child_tree_alive; then
            write_sup_log CHILD_STOPPED "childPid=$RUN_PID" "pgid=$RUN_PGID" "method=SIGTERM"
            write_child_env stopped
            return 0
        fi
        sleep 0.2
    done
    if (( RUN_PGID > 1 )); then
        kill -KILL -- "-$RUN_PGID" 2>/dev/null || true
    else
        kill -KILL "$RUN_PID" 2>/dev/null || true
    fi
    if command -v pkill >/dev/null 2>&1; then
        pkill -KILL -P "$RUN_PID" 2>/dev/null || true
    fi
    write_sup_log CHILD_STOPPED "childPid=$RUN_PID" "pgid=$RUN_PGID" "method=SIGKILL"
    write_child_env killed
}

# reap_group_leftovers — after the leader was reaped, end any group members it left behind.
reap_group_leftovers() {
    local i
    (( RUN_PGID > 1 )) || return 0
    if command -v pkill >/dev/null 2>&1; then
        pkill -TERM -P "$RUN_PID" 2>/dev/null || true
    fi
    [[ -n "$(group_live_members "$RUN_PGID")" ]] || return 0
    kill -TERM -- "-$RUN_PGID" 2>/dev/null || true
    for (( i = 0; i < STOP_GRACE_TICKS; i++ )); do
        if [[ -z "$(group_live_members "$RUN_PGID")" ]]; then
            write_sup_log CHILD_GROUP_CLEANED "pgid=$RUN_PGID" "method=SIGTERM"
            return 0
        fi
        sleep 0.2
    done
    kill -KILL -- "-$RUN_PGID" 2>/dev/null || true
    if command -v pkill >/dev/null 2>&1; then
        pkill -KILL -P "$RUN_PID" 2>/dev/null || true
    fi
    write_sup_log CHILD_GROUP_CLEANED "pgid=$RUN_PGID" "method=SIGKILL"
}

# on_signal <name> <exit-code> — TERM/INT/HUP: stop the child group, log STOP, exit.
on_signal() {
    local name="$1" rc="$2"
    write_sup_log STOP "reason=signal" "signal=$name" "childPid=$RUN_PID" "pgid=$RUN_PGID"
    if [[ "$CHILD_ACTIVE" == true ]]; then
        stop_child_group || true
        CHILD_ACTIVE=false
    fi
    exit "$rc"
}

# resolve_session_id <project_dir> <exe> — prints the newest root session id of the project
# (opencode session list --format json, bounded). Prints nothing when none is found.
resolve_session_id() {
    local dir="$1" exe="$2" out=""
    [[ -n "$exe" && -x "$exe" && -d "$dir" ]] || return 0
    out="$(cd -- "$dir" && timeout --kill-after=5 60 "$exe" session list --format json -n 50 </dev/null 2>/dev/null)" || return 0
    printf '%s' "$out" | PROJ_DIR="$dir" python3 -I -c "$PY_PICK_SESSION" 2>/dev/null || true
    return 0
}

# Picks the most recently updated session whose directory is PROJ_DIR (stdin: JSON list).
IFS= read -r -d '' PY_PICK_SESSION <<'PYEOF' || true
import json, os, re, sys
want = os.path.realpath(os.environ.get("PROJ_DIR", ""))
try:
    rows = json.loads(sys.stdin.read())
except ValueError:
    sys.exit(0)
if not isinstance(rows, list):
    sys.exit(0)
best = None
for r in rows:
    if not isinstance(r, dict):
        continue
    sid = r.get("id")
    if not isinstance(sid, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", sid):
        continue
    d = r.get("directory")
    if isinstance(d, str) and d and os.path.realpath(d) != want:
        continue
    upd = r.get("updated")
    upd = upd if isinstance(upd, (int, float)) else 0
    if best is None or upd > best[0]:
        best = (upd, sid)
if best is not None:
    sys.stdout.write(best[1])
PYEOF

# set_session_id <session.json> <id> — replaces only sessionId (atomic write).
set_session_id() {
    SESS_ID="$2" python3 -I -c "$PY_SET_SESSION" "$1"
}

IFS= read -r -d '' PY_SET_SESSION <<'PYEOF' || true
import json, os, sys
path = sys.argv[1]
sid = os.environ["SESS_ID"]
with open(path, encoding="utf-8-sig") as f:
    obj = json.load(f)
if not isinstance(obj, dict):
    sys.exit("session spec is not a JSON object: " + path)
obj["sessionId"] = sid
tmp = path + ".tmp"
with open(tmp, "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False, indent=2)
    f.write("\n")
os.replace(tmp, path)
PYEOF

# argv_session_id — the session id named by SPEC_ARGV (-s / --session), or empty.
argv_session_id() {
    local i
    for (( i = 0; i < ${#SPEC_ARGV[@]}; i++ )); do
        case "${SPEC_ARGV[i]}" in
            -s|--session)
                if (( i + 1 < ${#SPEC_ARGV[@]} )); then
                    printf '%s' "${SPEC_ARGV[i+1]}"
                fi
                return 0
                ;;
        esac
    done
    return 0
}

# ensure_initial_session_id — record the session that argv launches, before the first run.
# An explicit -s/--session in argv is authoritative (no heuristic). Without one, fall back
# to the newest session for the project. Fail-closed when neither exists: no guessing.
ensure_initial_session_id() {
    local from_argv sid
    from_argv="$(argv_session_id)"
    if [[ -n "$from_argv" ]]; then
        if [[ "$from_argv" != "$SPEC_SESSION" ]]; then
            if ! set_session_id "$SPEC_PATH" "$from_argv"; then
                log_err "argv names session $from_argv but it could not be written to $SPEC_PATH (fail-closed)"
                return 1
            fi
            SPEC_SESSION="$from_argv"
        fi
        return 0
    fi
    [[ -n "$SPEC_SESSION" ]] && return 0
    sid="$(resolve_session_id "$PROJECT_DIR" "$RESOLVED_EXE")"
    if [[ -z "$sid" ]]; then
        log_err "session.json has no sessionId and no opencode session was found for $PROJECT_DIR."
        log_err "Refusing to start (fail-closed): PHASE3 cannot resume an unnamed session."
        log_err "Create a session first: (cd $PROJECT_DIR && opencode run --auto 'hi'), or set \"sessionId\" in $SPEC_PATH, then retry."
        return 1
    fi
    if set_session_id "$SPEC_PATH" "$sid"; then
        SPEC_SESSION="$sid"
        log_info "sessionId resolved and written to $SPEC_PATH: $sid"
        return 0
    fi
    log_err "found session $sid but could not write it to $SPEC_PATH (fail-closed)"
    return 1
}

# refresh_session_id <attempt> — after a crash, record the session that was running.
# When argv names a session, that id is the truth; never replace it with a heuristic newest
# session (the relaunched argv would then disagree with PHASE3). Only resolve when unknown.
refresh_session_id() {
    local attempt="$1" sid
    if [[ -n "$SPEC_SESSION" ]]; then
        write_sup_log SESSION_RESOLVED "attempt=$attempt" "found=true" "sessionId=$SPEC_SESSION" "source=session-id"
        return 0
    fi
    sid="$(resolve_session_id "$PROJECT_DIR" "$RESOLVED_EXE")"
    if [[ -z "$sid" ]]; then
        write_sup_log SESSION_RESOLVED "attempt=$attempt" "found=false" "sessionId=$SPEC_SESSION" "reason=not_found"
        log_warn "sessionId unresolved after crash attempt=$attempt; PHASE3 continue is skipped. Give $PROJECT_DIR a real session (cd $PROJECT_DIR && opencode run --auto 'hi') and restart the supervisor."
        return 0
    fi
    if set_session_id "$SPEC_PATH" "$sid"; then
        SPEC_SESSION="$sid"
    else
        log_warn "session.json sessionId update failed: $SPEC_PATH"
    fi
    write_sup_log SESSION_RESOLVED "attempt=$attempt" "found=true" "sessionId=$sid" "source=session-list"
}

# Sets RESOLVED_EXE or dies. Not called inside $(...) so die/fail exits this shell.
resolve_opencode_exe() {
    local candidate="$HOME/.opencode/bin/opencode"
    if [[ -f "$candidate" && -x "$candidate" ]]; then
        RESOLVED_EXE="$candidate"
        return 0
    fi
    if candidate="$(command -v opencode 2>/dev/null)" && [[ -n "$candidate" ]]; then
        RESOLVED_EXE="$candidate"
        return 0
    fi
    fail "opencode executable not found (looked for ~/.opencode/bin/opencode and PATH)."
}

# Validates session.json and sets SPEC_CWD, SPEC_MODE, SPEC_AUTO, SPEC_SESSION, SPEC_ARGV.
read_spec() {
    local path="$1"
    if [[ ! -f "$path" ]]; then
        fail "session spec not found: $path"
    fi
    local tmp
    tmp="$(mktemp)"
    if ! python3 -I -c "$PY_READ_SPEC" "$path" >"$tmp"; then
        rm -f -- "$tmp"
        fail "session spec rejected: $path"
    fi
    local -a fields=()
    mapfile -d '' -t fields <"$tmp"
    rm -f -- "$tmp"
    SPEC_CWD="${fields[0]}"
    SPEC_MODE="${fields[1]}"
    SPEC_AUTO="${fields[2]}"
    SPEC_SESSION="${fields[3]}"
    SPEC_ARGV=("${fields[@]:4}")
}

# Validation + normalization of session.json. Emits NUL-separated records:
# cwd, mode, auto(true|false), sessionId, then each argv token.
IFS= read -r -d '' PY_READ_SPEC <<'PYEOF' || true
import json, sys
path = sys.argv[1]

def bail(msg):
    print("ERROR: " + msg, file=sys.stderr)
    sys.exit(2)

try:
    with open(path, encoding="utf-8-sig") as f:
        raw = f.read()
except (OSError, UnicodeDecodeError) as e:
    bail("session spec unreadable: %s" % e)
if not raw.strip():
    bail("session spec is empty: " + path)
try:
    obj = json.loads(raw)
except ValueError as e:
    bail("session spec is not valid JSON: %s" % e)
if obj is None:
    bail("session spec parsed to null")

def prop(name):
    return obj.get(name) if isinstance(obj, dict) else None

argv = prop("argv")
if not isinstance(argv, list) or len(argv) == 0:
    bail("session spec 'argv' must be a non-empty array")
cwd = prop("cwd")
if cwd is None or str(cwd).strip() == "":
    bail("session spec 'cwd' is required")
mode = prop("mode")
mode_str = "" if mode is None else str(mode)
if mode_str.strip() and mode_str not in ("tui", "run"):
    bail("session spec 'mode' must be 'tui' or 'run' (or omit it to infer from argv)")
auto = bool(prop("auto"))
session = prop("sessionId")
session_str = "" if session is None else str(session)

out = [str(cwd), mode_str, "true" if auto else "false", session_str]
out += ["" if t is None else str(t) for t in argv]
sys.stdout.buffer.write("".join(x + "\0" for x in out).encode("utf-8"))
PYEOF

# Writes a crash record. Argv comes on stdin (NUL-separated); scalars come from env.
IFS= read -r -d '' PY_CRASH_FILE <<'PYEOF' || true
import datetime, json, os, sys

def tail(p, n=4096):
    try:
        with open(p, "rb") as f:
            f.seek(0, 2)
            size = f.tell()
            f.seek(max(0, size - n))
            return f.read().decode("utf-8", "replace")
    except OSError:
        return ""

e = os.environ
raw_argv = sys.stdin.buffer.read().decode("utf-8", "replace")
argv = raw_argv.split("\0")[:-1] if raw_argv else []
code = e.get("CRASH_EXIT_CODE", "")
obj = {
    "schema": "opencode-supervisor/crash@1",
    "timestamp": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
    "attempt": int(e["CRASH_ATTEMPT"]),
    "projectDir": e["CRASH_PROJECT_DIR"],
    "cwd": e["CRASH_CWD"],
    "mode": e["CRASH_MODE"],
    "auto": e["CRASH_AUTO"] == "true",
    "sessionId": e["CRASH_SESSION_ID"],
    "argv": argv,
    "exitCode": int(code) if code not in ("", "unknown") else None,
    "exitKnown": e["CRASH_EXIT_KNOWN"] == "true",
    "lifetimeSec": float(e["CRASH_LIFETIME"]),
    "stdinHeld": e["CRASH_STDIN_HELD"] == "true",
    "classification": e["CRASH_CLASS"],
    "abnormal": e["CRASH_ABNORMAL"] == "true",
    "reason": e["CRASH_REASON"],
    "signal": e["CRASH_SIGNAL"],
    "stderrTail": tail(e["CRASH_STDERR_FILE"]),
    "stdoutTail": tail(e["CRASH_STDOUT_FILE"]),
}
with open(e["CRASH_PATH"], "w", encoding="utf-8") as f:
    json.dump(obj, f, ensure_ascii=False, indent=2)
    f.write("\n")
PYEOF

# classify_run <exit_code> <exit_known> <lifetime_ms> <stderr_tail> <stdout_tail>
# Sets VERDICT_ABORTED, VERDICT_REASON, VERDICT_SIGNAL, VERDICT_CLASS.
classify_run() {
    local code="$1" known="$2" life_ms="$3" err_tail="$4" out_tail="$5"
    local combined="$err_tail" sig

    VERDICT_SIGNAL=""

    if [[ -n "$out_tail" ]]; then
        combined+=$'\n'"$out_tail"
    fi

    # 1) Crash signature wins even when the exit code looks clean.
    if [[ -n "$combined" ]]; then
        sig="$(grep -Eio -m1 -e "$CRASH_PATTERN" <<<"$combined" || true)"
        if [[ -n "$sig" ]]; then
            VERDICT_ABORTED=true; VERDICT_REASON=crash_signature; VERDICT_SIGNAL="$sig"
            VERDICT_CLASS=crash
            return 0
        fi
    fi

    # 2) Unreadable exit code is treated as a crash.
    if [[ "$known" != true || -z "$code" ]]; then
        VERDICT_ABORTED=true; VERDICT_REASON=unknown_exit; VERDICT_SIGNAL=unreadable
        VERDICT_CLASS=unknown
        return 0
    fi

    # 3) Nonzero exit code.
    if (( code != 0 )); then
        VERDICT_ABORTED=true; VERDICT_REASON=nonzero_exit; VERDICT_SIGNAL=exit_code
        VERDICT_CLASS=nonzero
        return 0
    fi

    # 4) exit 0 is only clean if the process actually lived (>= 5 s).
    if (( life_ms < 5000 )); then
        VERDICT_ABORTED=true; VERDICT_REASON=short_lived; VERDICT_SIGNAL=stdin_eof
        VERDICT_CLASS=short_lived
        return 0
    fi

    VERDICT_ABORTED=false; VERDICT_REASON=clean_exit; VERDICT_SIGNAL=""
    VERDICT_CLASS=clean
}

# Helper scripts run with a hard timeout. Returns 0 only on a zero exit code.
invoke_helper() {
    local script="$1"; shift
    if [[ ! -f "$script" ]]; then
        return 1
    fi
    if timeout --kill-after=5 120 bash "$script" "$@" </dev/null; then
        return 0
    fi
    return 1
}

backoff_ms() {
    local n="$1"
    if (( n - 1 >= 6 )); then
        echo 60000
        return 0
    fi
    local d=$(( 2000 * (1 << (n - 1)) ))
    if (( d > 60000 )); then
        d=60000
    fi
    echo "$d"
}

ms_to_seconds() {
    local ms="$1"
    printf '%d.%03d' $(( ms / 1000 )) $(( ms % 1000 ))
}

# Spawns one run (blocking), then classifies it from a real exit code.
# Sets RUN_* globals (see below). Never dies on a child failure.
run_one() {
    local exe="$1" cwd="$2" policy="$3"
    shift 3
    # "$@" is the argv (without the executable).

    RUN_EXIT_CODE=""
    RUN_EXIT_KNOWN=false
    RUN_PID=0
    RUN_STDERR_TAIL=""
    RUN_STDOUT_TAIL=""
    RUN_LIFETIME_MS=0
    RUN_STDIN_POLICY="$policy"
    RUN_STDIN_HELD=true
    if [[ "$policy" == closed ]]; then
        RUN_STDIN_HELD=false
    fi

    if [[ ! -x "$exe" ]]; then
        RUN_VERDICT_ABORTED=true; RUN_VERDICT_REASON=launch_failed; RUN_VERDICT_SIGNAL=launch
        RUN_VERDICT_CLASS=launch
        RUN_STDERR_TAIL="launch_error: executable not runnable: $exe"$'\n'"$(file_tail_text "$STDERR_PATH")"
        return 0
    fi
    if [[ ! -d "$cwd" ]]; then
        RUN_VERDICT_ABORTED=true; RUN_VERDICT_REASON=launch_failed; RUN_VERDICT_SIGNAL=launch
        RUN_VERDICT_CLASS=launch
        RUN_STDERR_TAIL="launch_error: working directory not found: $cwd"$'\n'"$(file_tail_text "$STDERR_PATH")"
        return 0
    fi

    local start_ns end_ns hold_fd="" fifo="" child code=0

    : >"$STDOUT_PATH"
    : >"$STDERR_PATH"

    start_ns="$(date +%s%N)"

    # The child leads its own session and process group (setsid): PGID == child PID, so
    # the whole tree can be signalled. Without setsid there is no group of our own
    # (RUN_PGID stays 0) and only the child PID is signalled, never our own group.
    local -a wrap=()
    local i
    if command -v setsid >/dev/null 2>&1; then
        wrap=(setsid)
    fi

    if [[ "$policy" == closed ]]; then
        # run mode: stdin is /dev/null, so the child sees EOF.
        (cd -- "$cwd" && exec ${wrap[@]+"${wrap[@]}"} "$exe" "$@") </dev/null >"$STDOUT_PATH" 2>"$STDERR_PATH" &
        child=$!
    else
        # TUI mode: keep a FIFO writer open so the child never sees EOF.
        fifo="$STATE_DIR/.stdin-hold.$$"
        rm -f -- "$fifo"
        mkfifo -m 600 -- "$fifo"
        exec {hold_fd}<>"$fifo"
        (cd -- "$cwd" && exec ${wrap[@]+"${wrap[@]}"} "$exe" "$@") <"$fifo" >"$STDOUT_PATH" 2>"$STDERR_PATH" {hold_fd}>&- &
        child=$!
    fi
    RUN_PID="$child"
    RUN_PGID=0
    if (( ${#wrap[@]} > 0 )); then
        # The subshell still has the supervisor's group until setsid runs; poll briefly.
        for (( i = 0; i < 50; i++ )); do
            if [[ "$(proc_pgid "$child")" == "$child" ]]; then
                RUN_PGID="$child"
                break
            fi
            proc_alive "$child" || break
            sleep 0.05
        done
    fi
    RUN_START="$(proc_starttime "$child")"
    CHILD_ACTIVE=true
    write_child_env running

    wait "$child" || code=$?
    CHILD_ACTIVE=false
    RUN_EXIT_CODE="$code"
    RUN_EXIT_KNOWN=true
    reap_group_leftovers
    write_child_env exited

    end_ns="$(date +%s%N)"

    if [[ -n "$hold_fd" ]]; then
        exec {hold_fd}>&-
        rm -f -- "$fifo"
    fi

    RUN_LIFETIME_MS=$(( (end_ns - start_ns) / 1000000 ))
    if (( RUN_LIFETIME_MS < 0 )); then
        RUN_LIFETIME_MS=0
    fi

    RUN_STDERR_TAIL="$(file_tail_text "$STDERR_PATH")"
    RUN_STDOUT_TAIL="$(file_tail_text "$STDOUT_PATH")"
    classify_run "$RUN_EXIT_CODE" "$RUN_EXIT_KNOWN" "$RUN_LIFETIME_MS" "$RUN_STDERR_TAIL" "$RUN_STDOUT_TAIL"
    RUN_VERDICT_ABORTED="$VERDICT_ABORTED"
    RUN_VERDICT_REASON="$VERDICT_REASON"
    RUN_VERDICT_SIGNAL="$VERDICT_SIGNAL"
    RUN_VERDICT_CLASS="$VERDICT_CLASS"
}

# write_crash_file <attempt> <exit_code|unknown> <exit_known> <lifetime_ms> <stdin_held>
write_crash_file() {
    local attempt="$1" code="$2" known="$3" life_ms="$4" held="$5"
    ensure_state_dir
    local stamp path n=1
    stamp="$(date +%Y%m%d-%H%M%S)"
    path="$STATE_DIR/crash-$stamp.json"
    while [[ -e "$path" ]]; do
        path="$STATE_DIR/crash-$stamp-$n.json"
        n=$(( n + 1 ))
    done

    local life_sec
    life_sec="$(ms_to_seconds "$life_ms")"

    if printf '%s\0' "${SPEC_ARGV[@]}" | \
        CRASH_PATH="$path" \
        CRASH_ATTEMPT="$attempt" \
        CRASH_PROJECT_DIR="$PROJECT_DIR" \
        CRASH_CWD="$SPEC_CWD" \
        CRASH_MODE="$SPEC_MODE" \
        CRASH_AUTO="$SPEC_AUTO" \
        CRASH_SESSION_ID="$SPEC_SESSION" \
        CRASH_EXIT_CODE="$code" \
        CRASH_EXIT_KNOWN="$known" \
        CRASH_LIFETIME="$life_sec" \
        CRASH_STDIN_HELD="$held" \
        CRASH_CLASS="$RUN_VERDICT_CLASS" \
        CRASH_ABNORMAL="$RUN_VERDICT_ABORTED" \
        CRASH_REASON="$RUN_VERDICT_REASON" \
        CRASH_SIGNAL="$RUN_VERDICT_SIGNAL" \
        CRASH_STDERR_FILE="$STDERR_PATH" \
        CRASH_STDOUT_FILE="$STDOUT_PATH" \
        python3 -I -c "$PY_CRASH_FILE"; then
        :
    else
        log_warn "crash file write failed: $path"
    fi
}

# phase1_cleanup <attempt> <dead_pid>
phase1_cleanup() {
    local attempt="$1" dead="$2"
    write_sup_log PHASE1_BEGIN "attempt=$attempt" "deadPid=$dead"

    local cleanup="$SCRIPT_DIR/opencode-crash-cleanup.sh"
    if [[ -f "$cleanup" ]]; then
        local ok=false
        if invoke_helper "$cleanup" --dead-pid "$dead" --project-dir "$PROJECT_DIR" --state-dir "$STATE_DIR"; then
            ok=true
        fi
        write_sup_log PHASE1_END "attempt=$attempt" via=external "ok=$ok" timeoutMs=120000
        return 0
    fi

    # Conservative inline fallback: archive the crash stderr so the next run's
    # log is distinguishable. Nothing destructive (no delete, no VACUUM, no kill).
    if [[ -s "$STDERR_PATH" ]]; then
        local stamp
        stamp="$(date +%Y%m%d-%H%M%S)"
        cp -- "$STDERR_PATH" "$STATE_DIR/stderr-$stamp-$attempt.log" 2>/dev/null || true
    fi
    write_sup_log PHASE1_END "attempt=$attempt" via=inline
}

# phase3_continue <attempt> <session_id> <mode>
phase3_continue() {
    local attempt="$1" sid="$2" mode="$3"
    if [[ -z "$sid" ]]; then
        # An empty id would make `continue` fail on its own check; skip and say why.
        write_sup_log PHASE3_END "attempt=$attempt" via=skipped "reason=no_session_id"
        return 0
    fi
    write_sup_log PHASE3_START "attempt=$attempt" "sessionId=$sid" "mode=$mode"

    local cont="$SCRIPT_DIR/opencode-continue.sh"
    if [[ -f "$cont" ]]; then
        local ok=false
        if invoke_helper "$cont" --session-id "$sid" --project-dir "$PROJECT_DIR" --mode "$mode" --state-dir "$STATE_DIR"; then
            ok=true
        fi
        write_sup_log PHASE3_END "attempt=$attempt" via=external "ok=$ok" timeoutMs=120000
        return 0
    fi
    write_sup_log PHASE3_END "attempt=$attempt" via=inline
}

# ---------------------------------------------------------------------------
# Argument parsing
# ---------------------------------------------------------------------------
parse_args() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --project-dir) [[ $# -ge 2 ]] || fail "--project-dir requires a value"; PROJECT_DIR="$2"; shift 2 ;;
            --spec-path) [[ $# -ge 2 ]] || fail "--spec-path requires a value"; SPEC_PATH="$2"; shift 2 ;;
            --max-restarts) [[ $# -ge 2 ]] || fail "--max-restarts requires a value"; MAX_RESTARTS="$2"; shift 2 ;;
            --dry-run) DRY_RUN_MODE=true; shift ;;
            --resolve-session-id) RESOLVE_ONLY=true; shift ;;
            -h|--help) usage; exit 0 ;;
            *) usage >&2; fail "unknown option: $1" ;;
        esac
    done
    if [[ -z "$PROJECT_DIR" ]]; then
        usage >&2
        fail "--project-dir is required"
    fi
    if ! [[ "$MAX_RESTARTS" =~ ^[0-9]+$ ]]; then
        fail "--max-restarts must be a non-negative integer: $MAX_RESTARTS"
    fi
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
main() {
    parse_args "$@"

    STATE_DIR="$PROJECT_DIR/.opencode/state/supervisor"
    if [[ -z "$SPEC_PATH" ]]; then
        SPEC_PATH="$STATE_DIR/session.json"
    fi
    LOG_PATH="$STATE_DIR/supervisor.log"
    STDOUT_PATH="$STATE_DIR/opencode.stdout.log"
    STDERR_PATH="$STATE_DIR/opencode.stderr.log"

    if [[ "$RESOLVE_ONLY" == true ]]; then
        resolve_opencode_exe
        resolve_session_id "$PROJECT_DIR" "$RESOLVED_EXE"
        exit 0
    fi

    CHILD_ENV="$STATE_DIR/child.env"
    SUP_START="$(proc_starttime $$)"

    read_spec "$SPEC_PATH"

    resolve_opencode_exe
    local exe="$RESOLVED_EXE"
    local cwd="$SPEC_CWD"

    if [[ -z "$cwd" ]]; then
        fail "session spec 'cwd' is empty"
    fi

    # `run` is non-interactive and must receive EOF; TUI keeps stdin open.
    local has_auto=false has_run_sub=false tok
    for tok in "${SPEC_ARGV[@]}"; do
        [[ "$tok" == --auto ]] && has_auto=true
        [[ "$tok" == run ]] && has_run_sub=true
    done
    local effective_mode="tui"
    if [[ "$has_run_sub" == true || "$SPEC_MODE" == run ]]; then
        effective_mode="run"
    fi
    local stdin_policy="held"
    if [[ "$effective_mode" == run ]]; then
        stdin_policy="closed"
    fi

    if [[ "$DRY_RUN_MODE" == true ]]; then
        local argv_joined="" tokens_line="" sep="" tok_sep="" t
        for t in "${SPEC_ARGV[@]}"; do
            argv_joined+="$sep$t"; sep=" "
            tokens_line+="$tok_sep$t"; tok_sep=" | "
        done

        echo '=== opencode-supervisor DryRun ==='
        echo "ProjectDir    : $PROJECT_DIR"
        echo "StateDir      : $STATE_DIR"
        echo "SpecPath      : $SPEC_PATH"
        echo "Exe           : $exe"
        echo "cwd           : $cwd"
        echo "mode          : ${SPEC_MODE}  auto=${SPEC_AUTO}  autoFlagPresent=${has_auto}  sessionId=${SPEC_SESSION}"
        echo "stdinPolicy   : ${stdin_policy}  resolvedMode=${effective_mode}"
        echo "argv tokens   : ${tokens_line}"
        echo "argv command  : $exe $argv_joined"
        echo "maxCrashes    : $MAX_RESTARTS"
        echo 'Planned phase sequence per crash:'
        echo '  CRASH_DETECTED -> crash-<ts>.json -> PHASE1_BEGIN -> cleanup -> PHASE1_END -> RETRY_BACKOFF -> PHASE2_START -> (relaunch same argv) -> PHASE3_START -> continue -> PHASE3_END'
        echo 'Outer loop:'
        echo '  launch -> wait exit -> STOP(clean_exit) when exit==0 and stderr clean, else crash recovery -> repeat until consecutive crashes reach maxCrashes'
        local a
        for (( a = 1; a <= MAX_RESTARTS; a++ )); do
            echo "  crash #$a -> backoff $(backoff_ms "$a") ms"
        done
        echo 'DryRun: no process spawned, no state or log files written.'
        return 0
    fi

    # Fail-closed before the first launch: PHASE3 needs a real session id, so an empty one
    # is resolved once here and written back, or the supervisor refuses to start.
    ensure_initial_session_id || fail "sessionId unresolved; refusing to start (fail-closed)"

    ensure_state_dir
    write_sup_log STDIN_POLICY "stdinPolicy=$stdin_policy" "mode=$effective_mode"

    # Signals stop the child group (see on_signal) before the supervisor exits.
    trap 'on_signal TERM 143' TERM
    trap 'on_signal INT 130' INT
    trap 'on_signal HUP 129' HUP

    local consecutive=0 run_count=0 delay

    # Initial launch (not a PHASE2 relaunch; no phase marker is emitted here).
    run_count=$(( run_count + 1 ))
    run_one "$exe" "$cwd" "$stdin_policy" "${SPEC_ARGV[@]}"

    while true; do
        if [[ "$RUN_VERDICT_ABORTED" != true ]]; then
            write_sup_log STOP "reason=clean_exit" "runs=$run_count" "lastExit=$RUN_EXIT_CODE" "lifetimeSec=$(ms_to_seconds "$RUN_LIFETIME_MS")"
            break
        fi

        # Abnormal exit.
        consecutive=$(( consecutive + 1 ))
        local dead_pid="$RUN_PID"
        local exit_text="unknown"
        if [[ "$RUN_EXIT_KNOWN" == true && -n "$RUN_EXIT_CODE" ]]; then
            exit_text="$RUN_EXIT_CODE"
        fi
        write_sup_log CRASH_DETECTED \
            "attempt=$consecutive" \
            "exitCode=$exit_text" \
            "exitKnown=$RUN_EXIT_KNOWN" \
            "classification=$RUN_VERDICT_CLASS" \
            "reason=$RUN_VERDICT_REASON" \
            "signal=$RUN_VERDICT_SIGNAL" \
            "lifetimeSec=$(ms_to_seconds "$RUN_LIFETIME_MS")" \
            "stdinHeld=$RUN_STDIN_HELD" \
            "stdinPolicy=$RUN_STDIN_POLICY" \
            "deadPid=$dead_pid" \
            "runs=$run_count"

        # The session that was running is the newest one of this project. Record it now,
        # before the crash file and before PHASE3 reads SPEC_SESSION.
        refresh_session_id "$consecutive"

        write_crash_file "$consecutive" "$RUN_EXIT_CODE" "$RUN_EXIT_KNOWN" "$RUN_LIFETIME_MS" "$RUN_STDIN_HELD"

        if (( consecutive >= MAX_RESTARTS )); then
            write_sup_log STOP "reason=max_consecutive_crashes" "crashes=$consecutive" "max=$MAX_RESTARTS"
            break
        fi

        # PHASE1: cleanup must finish before any new process is started.
        phase1_cleanup "$consecutive" "$dead_pid"

        # Backoff: delayMs = min(60000, 2000 * 2^(attempt-1)).
        delay="$(backoff_ms "$consecutive")"
        write_sup_log RETRY_BACKOFF "attempt=$consecutive" "delayMs=$delay"
        # Backgrounded sleep + wait, so a TERM/INT/HUP is handled without waiting out the delay.
        sleep "$(ms_to_seconds "$delay")" & wait $! || true

        # PHASE2: relaunch the SAME argv. PHASE1_END was already written above.
        write_sup_log PHASE2_START "attempt=$consecutive" "delayMs=$delay"
        run_count=$(( run_count + 1 ))
        # PHASE3 before the relaunch: the crashed child is gone, so the session is free and
        # the continue prompt persists. Injecting it after the relaunch loses the prompt to
        # the new child holding the same session (observed as exit 0 with no DB message).
        phase3_continue "$consecutive" "$SPEC_SESSION" "$SPEC_MODE"
        run_one "$exe" "$cwd" "$stdin_policy" "${SPEC_ARGV[@]}"
    done
}

trap on_exit EXIT

main "$@"
