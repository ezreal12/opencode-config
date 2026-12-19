#!/usr/bin/env bash
# scripts/opencode-continue.sh
# Port of scripts/opencode-continue.ps1 (Windows PowerShell) to Ubuntu/bash.
#
# Resume an interrupted OpenCode session after the supervisor detected a crash.
# Two injection paths:
#   run : opencode run -s <SESSION_ID> --auto "<PROMPT_TEXT>"
#         launched with cwd = --project-dir, stdout/stderr redirected to
#         <STATE_DIR>/continue.out.log and <STATE_DIR>/continue.err.log.
#         If the CLI rejects the argument combination it exits non-zero within
#         --startup-timeout-sec; that exit code is returned.
#   tui : tmux new-session -d -s <name> -c <PROJECT_DIR> "opencode -s <SESSION_ID> --auto"
#         then tmux send-keys -t <name> "<PROMPT_TEXT>" Enter.
#         Exit 3 when tmux is not installed.
#
# Every attempt logs PHASE3_START and PHASE3_END to <STATE_DIR>/supervisor.log as
# "<ISO8601> <TOKEN> [k=v ...]" with mode=<mode> and sessionId=<id>.
#
# Exit codes:
#   0    started OK (run: process still running, or finished 0 inside the startup window)
#   1    unexpected error
#   3    tui requested but tmux is not available
#   4    opencode executable not found
#   n    run: the CLI exited with code n inside the startup window (argument rejection)
#   124  tmux step exceeded its explicit timeout
#
# This script only builds and starts commands. It never prompts interactively.
set -euo pipefail
set -E

# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
SCRIPT_TAG="opencode-continue"
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
DRY_RUN=false
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
VERBOSE=false
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

DEFAULT_PROMPT='Continue from the last checkpoint. The previous turn was interrupted by a crash. Read .opencode/state/supervisor/checkpoint.json and resume the task without repeating completed work.'

# Windows default was <project>\.opencode\state\supervisor (a machine-specific
# path). On Ubuntu the default is the repo-local state dir; the supervisor always passes
# --state-dir explicitly.
SESSION_ID=""
PROJECT_DIR=""
MODE=""
STATE_DIR="$REPO_ROOT/.opencode/state/supervisor"
PROMPT_TEXT="$DEFAULT_PROMPT"
STARTUP_TIMEOUT_SEC=20

usage() {
    cat <<'USAGE'
Usage: opencode-continue.sh --session-id ID --project-dir DIR --mode tui|run [options]

Resume an OpenCode session after a crash by injecting a continue prompt.

Required:
  --session-id ID          OpenCode session id to resume
  --project-dir DIR        project directory (cwd for opencode / tmux)
  --mode tui|run           injection path

Options:
  --state-dir DIR          supervisor state dir
                           (default: <repo>/.opencode/state/supervisor)
  --prompt-text TEXT       message to inject
  --startup-timeout-sec N  run mode: startup window in seconds (default 20)
  --dry-run                build and log the command, start nothing
  -h, --help               show this help

Exit codes: 0 started, 1 error, 3 tmux missing (tui), 4 opencode missing,
            n run-mode CLI exit inside the startup window, 124 tmux timeout.
USAGE
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --session-id) [[ $# -ge 2 ]] || die "--session-id requires a value"; SESSION_ID="$2"; shift 2 ;;
        --project-dir) [[ $# -ge 2 ]] || die "--project-dir requires a value"; PROJECT_DIR="$2"; shift 2 ;;
        --mode) [[ $# -ge 2 ]] || die "--mode requires a value"; MODE="$2"; shift 2 ;;
        --state-dir) [[ $# -ge 2 ]] || die "--state-dir requires a value"; STATE_DIR="$2"; shift 2 ;;
        --prompt-text) [[ $# -ge 2 ]] || die "--prompt-text requires a value"; PROMPT_TEXT="$2"; shift 2 ;;
        --startup-timeout-sec) [[ $# -ge 2 ]] || die "--startup-timeout-sec requires a value"; STARTUP_TIMEOUT_SEC="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown argument: $1" ;;
    esac
done

[[ -n "$SESSION_ID" ]] || { usage >&2; die "--session-id is required"; }
[[ -n "$PROJECT_DIR" ]] || { usage >&2; die "--project-dir is required"; }
case "$MODE" in
    tui|run) ;;
    *) usage >&2; die "--mode must be tui or run" ;;
esac
[[ "$STARTUP_TIMEOUT_SEC" =~ ^[0-9]+$ ]] || die "--startup-timeout-sec must be a non-negative integer"

LOG_PATH="$STATE_DIR/supervisor.log"

# ── supervisor.log writer ("<ISO8601> <TOKEN> [k=v ...]", keys sorted) ──
iso_now() { date +%Y-%m-%dT%H:%M:%S.%3N%:z; }
now_ms() { date +%s%3N; }

# sup_log TOKEN k=v...  — appends to supervisor.log and echoes the line.
sup_log() {
    local token="$1"; shift
    local kv k v part line
    local -a parts=()
    if (( $# > 0 )); then
        while IFS= read -r kv; do
            k="${kv%%=*}"
            v="${kv#*=}"
            v="${v//$'\n'/ }"; v="${v//$'\t'/ }"; v="${v//$'\r'/ }"
            if [[ "$v" == *[[:space:]]* ]]; then part="$k='$v'"; else part="$k=$v"; fi
            parts+=("$part")
        done < <(printf '%s\n' "$@" | LC_ALL=C sort -t= -k1,1)
    fi
    line="$(iso_now) $token"
    if (( ${#parts[@]} > 0 )); then line+=" [${parts[*]}]"; else line+=" []"; fi
    mkdir -p "$STATE_DIR" 2>/dev/null || true
    if printf '%s\n' "$line" >> "$LOG_PATH" 2>/dev/null; then
        printf '%s\n' "$line"
    else
        printf 'LOG_FAIL %s\n' "$line"
    fi
}

# quote_display VALUE — shell-style quoting for the argv shown in log lines.
quote_display() {
    local v="$1"
    if [[ -z "$v" ]]; then
        printf '""'
    else
        case "$v" in
            *[[:space:]]*|*\"*) printf '"%s"' "${v//\"/\\\"}" ;;
            *) printf '%s' "$v" ;;
        esac
    fi
}

join_display() {
    local out="" a first=true
    for a in "$@"; do
        if [[ "$first" == true ]]; then first=false; else out+=" "; fi
        out+="$(quote_display "$a")"
    done
    printf '%s' "$out"
}

# proc_running PID — true when the pid exists and is not a zombie.
proc_running() {
    local p="$1" st
    [[ -r "/proc/$p/stat" ]] || return 1
    st="$(sed -e 's/^.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f1)"
    [[ -n "$st" && "$st" != Z && "$st" != X ]]
}

get_session_name() {
    local safe="${SESSION_ID//[^A-Za-z0-9_-]/}"
    [[ -n "$safe" ]] || safe="session"
    safe="${safe:0:32}"
    printf 'oc-cont-%s' "$safe"
}

# ── run mode ───────────────────────────────────────────────────────
run_mode() {
    local display_argv exe out_log err_log pid rc timeout_ms start_ms exited=false
    display_argv="opencode $(join_display run -s "$SESSION_ID" --auto "$PROMPT_TEXT")"

    sup_log PHASE3_START "mode=run" "sessionId=$SESSION_ID" "promptChars=${#PROMPT_TEXT}" \
        "argv=$display_argv" "cwd=$PROJECT_DIR" "dryRun=$DRY_RUN"

    exe="$(command -v opencode 2>/dev/null || true)"
    if [[ -z "$exe" ]]; then
        sup_log PHASE3_END "mode=run" "sessionId=$SESSION_ID" "exitCode=4" \
            "error=opencode-not-found" "argv=$display_argv"
        exit 4
    fi

    if [[ "$DRY_RUN" == true ]]; then
        sup_log PHASE3_END "mode=run" "sessionId=$SESSION_ID" "exitCode=0" \
            "dryRun=true" "argv=$display_argv"
        exit 0
    fi

    mkdir -p "$STATE_DIR"
    out_log="$STATE_DIR/continue.out.log"
    err_log="$STATE_DIR/continue.err.log"
    # Detached-from-terminal child; stdin closed so the CLI can never block on a prompt.
    (cd "$PROJECT_DIR" && exec "$exe" run -s "$SESSION_ID" --auto "$PROMPT_TEXT") \
        >"$out_log" 2>"$err_log" </dev/null &
    pid=$!

    timeout_ms=$(( (STARTUP_TIMEOUT_SEC > 1 ? STARTUP_TIMEOUT_SEC : 1) * 1000 ))
    start_ms="$(now_ms)"
    while true; do
        if ! proc_running "$pid"; then exited=true; break; fi
        if (( $(now_ms) - start_ms >= timeout_ms )); then break; fi
        sleep 0.2
    done

    if [[ "$exited" == true ]]; then
        rc=0
        wait "$pid" || rc=$?
        if (( rc == 0 )); then
            sup_log PHASE3_END "mode=run" "sessionId=$SESSION_ID" "exitCode=0" \
                "stdout=$out_log" "stderr=$err_log" "finishedInStartupWindow=true"
            exit 0
        fi
        sup_log PHASE3_END "mode=run" "sessionId=$SESSION_ID" "exitCode=$rc" \
            "stdout=$out_log" "stderr=$err_log" "rejected=true" "argv=$display_argv"
        exit "$rc"
    fi

    sup_log PHASE3_END "mode=run" "sessionId=$SESSION_ID" "exitCode=0" "pid=$pid" \
        "stdout=$out_log" "stderr=$err_log" "stillRunning=true"
    exit 0
}

# run_with_timeout SECONDS CMD... — sets RWT_RC (124 on timeout) and RWT_ERR.
run_with_timeout() {
    local secs="$1"; shift
    local errf
    errf="$(mktemp)"
    RWT_RC=0
    timeout --kill-after=5 "$secs" "$@" </dev/null >/dev/null 2>"$errf" || RWT_RC=$?
    if (( RWT_RC == 137 )); then RWT_RC=124; fi
    RWT_ERR="$(strip_ansi <"$errf" | tr -d '\r' | tr '\n' ' ')"
    rm -f "$errf"
}

# ── tui mode ───────────────────────────────────────────────────────
tui_mode() {
    local session_name inner_cmd display_argv tmux_exe
    session_name="$(get_session_name)"
    inner_cmd="opencode -s $SESSION_ID --auto"
    display_argv="tmux $(join_display new-session -d -s "$session_name" -c "$PROJECT_DIR" "$inner_cmd") ; tmux $(join_display send-keys -t "$session_name" "$PROMPT_TEXT" Enter)"

    sup_log PHASE3_START "mode=tui" "sessionId=$SESSION_ID" "promptChars=${#PROMPT_TEXT}" \
        "tmuxSession=$session_name" "argv=$display_argv" "cwd=$PROJECT_DIR" "dryRun=$DRY_RUN"

    tmux_exe="$(command -v tmux 2>/dev/null || true)"
    if [[ -z "$tmux_exe" ]]; then
        sup_log PHASE3_END "mode=tui" "sessionId=$SESSION_ID" "exitCode=3" \
            "error=tmux-not-available" "tmuxSession=$session_name"
        echo 'tmux is not available; install tmux (Ubuntu: sudo apt-get install tmux) for tui mode.'
        exit 3
    fi

    if [[ "$DRY_RUN" == true ]]; then
        sup_log PHASE3_END "mode=tui" "sessionId=$SESSION_ID" "exitCode=0" \
            "dryRun=true" "tmuxSession=$session_name"
        exit 0
    fi

    run_with_timeout 15 "$tmux_exe" new-session -d -s "$session_name" -c "$PROJECT_DIR" "$inner_cmd"
    if (( RWT_RC != 0 )); then
        sup_log PHASE3_END "mode=tui" "sessionId=$SESSION_ID" "exitCode=$RWT_RC" \
            "step=new-session" "stderr=$RWT_ERR" "tmuxSession=$session_name"
        exit "$RWT_RC"
    fi

    run_with_timeout 15 "$tmux_exe" send-keys -t "$session_name" "$PROMPT_TEXT" Enter
    if (( RWT_RC != 0 )); then
        sup_log PHASE3_END "mode=tui" "sessionId=$SESSION_ID" "exitCode=$RWT_RC" \
            "step=send-keys" "stderr=$RWT_ERR" "tmuxSession=$session_name"
        exit "$RWT_RC"
    fi

    sup_log PHASE3_END "mode=tui" "sessionId=$SESSION_ID" "exitCode=0" \
        "tmuxSession=$session_name" "injected=true"
    exit 0
}

# Any unexpected failure is logged as PHASE3_END exitCode=1 (PowerShell catch-all).
on_unexpected() {
    local rc=$?
    sup_log PHASE3_END "mode=${MODE:-}" "sessionId=${SESSION_ID:-}" "exitCode=1" \
        "error=unexpected-failure-line-$1-status-$rc" >/dev/null 2>&1 || true
    exit 1
}
trap 'on_unexpected $LINENO' ERR

if [[ ! -d "$STATE_DIR" ]]; then
    mkdir -p "$STATE_DIR"
fi

if [[ "$MODE" == run ]]; then
    run_mode
else
    tui_mode
fi
