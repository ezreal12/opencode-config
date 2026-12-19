#!/usr/bin/env bash
# tests/verifier-progress/run_e2e_lead.sh
#
# Ubuntu port of run_e2e_lead.ps1. Real Verifier-Team-Lead E2E for the shared
# verifier-progress contract (C4).
#
# What it proves:
#   - the Lead creates [Cx]/[Wx] todowrite items BEFORE verifier_loop_begin_dispatch
#   - the final report matches the todo list
#   - session_order.py accepts the transcript for N conditions
#
# Isolation: a throwaway copy of this repo is created under ${TMPDIR:-/tmp} and
# `opencode run` executes there, so the live .opencode/state/verifier-team-loop
# run is never touched. The EXIT trap removes the temp project unless --keep-temp.
#
# Process handling: the same setsid process-group + deadline pattern as
# run_e2e_vs.sh. `opencode run` never inherits this script's stdout.
#
# Usage:
#   ./tests/verifier-progress/run_e2e_lead.sh                 # fresh run, 2 conditions
#   ./tests/verifier-progress/run_e2e_lead.sh --conditions 2
#   ./tests/verifier-progress/run_e2e_lead.sh --transcript-file <path>   # analyze only
#   ./tests/verifier-progress/run_e2e_lead.sh --keep-temp        # keep the temp project
#
# Session-order contract (shared with run_e2e_vs.sh):
#   python3 session_order.py --mode lead|vs --transcript <jsonl> --conditions <N>
#   exit 0 = ordering + report checks passed.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

CONDITIONS=2
OUT_DIR=""
TRANSCRIPT_FILE=""
SESSION_ORDER=""
TIMEOUT_SEC=1200
KEEP_TEMP=false

usage() {
    cat <<'EOF'
Usage: run_e2e_lead.sh [options]

  --conditions <n>          Condition count for the run (default: 2).
  --out-dir <path>          Evidence directory (default: evidence/lead-<stamp>).
  --transcript-file <path>  Analyze an existing transcript; run nothing.
  --session-order <path>    Path to session_order.py (default: next to this script).
  --timeout-sec <n>         Hard timeout for `opencode run` (default: 1200).
  --keep-temp               Keep the temporary project directory.
  -h, --help                Show this help.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --conditions) [[ $# -ge 2 ]] || { echo "--conditions requires a value" >&2; exit 2; }; CONDITIONS="$2"; shift 2 ;;
        --out-dir) [[ $# -ge 2 ]] || { echo "--out-dir requires a value" >&2; exit 2; }; OUT_DIR="$2"; shift 2 ;;
        --transcript-file) [[ $# -ge 2 ]] || { echo "--transcript-file requires a value" >&2; exit 2; }; TRANSCRIPT_FILE="$2"; shift 2 ;;
        --session-order) [[ $# -ge 2 ]] || { echo "--session-order requires a value" >&2; exit 2; }; SESSION_ORDER="$2"; shift 2 ;;
        --timeout-sec) [[ $# -ge 2 ]] || { echo "--timeout-sec requires a value" >&2; exit 2; }; TIMEOUT_SEC="$2"; shift 2 ;;
        --keep-temp) KEEP_TEMP=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    esac
done

if [[ -z "$OUT_DIR" ]]; then
    OUT_DIR="$SCRIPT_DIR/evidence/lead-$(date +%Y%m%d-%H%M%S)"
fi
if [[ -z "$SESSION_ORDER" ]]; then
    SESSION_ORDER="$SCRIPT_DIR/session_order.py"
fi

log() { printf '[lead-e2e] %s\n' "$*"; }

PYTHON="$(command -v python3 || true)"

RESULT_PATH="$OUT_DIR/result.json"
CHILD_PID=""
TEMP_ROOT=""

R_OK=false
R_CONDITIONS="$CONDITIONS"
R_OUT_DIR="$OUT_DIR"
R_TRANSCRIPT=""
R_LEDGER=""
R_SESSION_ORDER_EXIT=""
R_ERROR=""
R_STARTED_AT=""
R_FINISHED_AT=""

iso_now() {
    python3 -c 'import datetime; print(datetime.datetime.now(datetime.timezone.utc).isoformat())'
}

kill_child_tree() {
    local pid="$1"
    if [[ -z "$pid" ]]; then
        return 0
    fi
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
    if [[ "$KEEP_TEMP" != true && -n "$TEMP_ROOT" && -d "$TEMP_ROOT" ]]; then
        rm -rf -- "$TEMP_ROOT"
    fi
    exit "$code"
}
trap cleanup EXIT INT TERM

write_result() {
    R_OK="$R_OK" \
    R_CONDITIONS="$R_CONDITIONS" \
    R_OUT_DIR="$R_OUT_DIR" \
    R_TRANSCRIPT="$R_TRANSCRIPT" \
    R_LEDGER="$R_LEDGER" \
    R_SESSION_ORDER_EXIT="$R_SESSION_ORDER_EXIT" \
    R_ERROR="$R_ERROR" \
    R_STARTED_AT="$R_STARTED_AT" \
    R_FINISHED_AT="$R_FINISHED_AT" \
    python3 - "$RESULT_PATH" <<'PY'
import json
import os
import sys

env = os.environ


def flag(key):
    return env.get(key, "false") == "true"


def optional(key):
    value = env.get(key, "")
    return None if value == "" else value


def number(key):
    value = env.get(key, "")
    if value == "":
        return None
    try:
        return int(value)
    except ValueError:
        return value


doc = {
    "ok": flag("R_OK"),
    "conditions": number("R_CONDITIONS"),
    "out_dir": optional("R_OUT_DIR"),
    "transcript": optional("R_TRANSCRIPT"),
    "ledger": optional("R_LEDGER"),
    "session_order_exit": number("R_SESSION_ORDER_EXIT"),
    "error": optional("R_ERROR"),
    "started_at": optional("R_STARTED_AT"),
    "finished_at": optional("R_FINISHED_AT"),
}
with open(sys.argv[1], "w", encoding="utf-8") as handle:
    handle.write(json.dumps(doc, indent=2, ensure_ascii=False) + "\n")
PY
}

# normalize_jsonl <src> <dst>
# `opencode run` output may be UTF-8 (redirect) or UTF-16 (PowerShell capture).
# Decode BOM-aware and always write UTF-8 without BOM.
normalize_jsonl() {
    python3 - "$1" "$2" <<'PY'
import codecs
import sys

src, dst = sys.argv[1], sys.argv[2]
with open(src, "rb") as handle:
    raw = handle.read()
text = raw.decode("utf-8-sig", errors="replace")
if text and text.count("\x00") > len(text) // 4:
    try:
        text = raw.decode("utf-16", errors="replace")
    except Exception:
        pass
with open(dst, "w", encoding="utf-8", newline="") as handle:
    handle.write(text)
PY
}

build_prompt() {
    local lines=()
    lines+=("Load the fable-method skill first with the skill tool (name fable-method). The task tool is blocked until it is loaded.")
    lines+=("Then load the verifier-progress skill and the verifier-team-loop skill, in that order.")
    lines+=("Follow the verifier-team-loop skill exactly.")
    lines+=("")
    lines+=("Before ANY dispatch, call todowrite with one [C1]..[Cn] item per condition (pending) and one [W1]..[Wm] item per work unit (owner + observable check).")
    lines+=("Update the same list before each dispatch and after each verifier_loop_wait.")
    lines+=("")
    lines+=("The work creates two files in the current directory:")
    lines+=("TASK: Create out1.txt containing exactly the word ALPHA and out2.txt containing exactly the word BETA.")

    local i
    for (( i = 1; i <= CONDITIONS; i++ )); do
        case "$i" in
            1) lines+=("COND: out1.txt exists and contains exactly ALPHA") ;;
            2) lines+=("COND: out2.txt exists and contains exactly BETA") ;;
            *) lines+=("COND: condition $i holds for out1.txt/out2.txt exact content") ;;
        esac
    done

    lines+=("")
    lines+=("Do not stop until verifier_loop_report returns complete:true. Then print the final report table (one row per condition with its verdict).")

    printf '%s\n' "${lines[@]}"
}

copy_temp_project() {
    local dest="$1"
    local rel src sub
    for rel in opencode.jsonc AGENTS.md; do
        src="$REPO_ROOT/$rel"
        if [[ -f "$src" ]]; then
            cp -f -- "$src" "$dest/$rel"
        fi
    done
    mkdir -p "$dest/.opencode"
    for sub in skills agents plugins instructions; do
        src="$REPO_ROOT/.opencode/$sub"
        if [[ -d "$src" ]]; then
            cp -R -- "$src" "$dest/.opencode/"
        fi
    done
}

run_opencode() {
    local workdir="$1" prompt="$2" out="$3" err="$4"
    if command -v setsid >/dev/null 2>&1; then
        setsid opencode run --agent Verifier-Team-Lead --auto --format json "$prompt" \
            <"/dev/null" >"$out" 2>"$err" &
    else
        opencode run --agent Verifier-Team-Lead --auto --format json "$prompt" \
            <"/dev/null" >"$out" 2>"$err" &
    fi
    CHILD_PID=$!

    local deadline now timed_out=false
    deadline=$(( $(date +%s) + TIMEOUT_SEC ))
    while kill -0 "$CHILD_PID" 2>/dev/null; do
        now="$(date +%s)"
        if (( now >= deadline )); then
            timed_out=true
            break
        fi
        sleep 1
    done

    if [[ "$timed_out" == true ]]; then
        kill_child_tree "$CHILD_PID"
        CHILD_PID=""
        return 124
    fi

    local rc=0
    wait "$CHILD_PID" || rc=$?
    CHILD_PID=""
    return "$rc"
}

main() {
    R_STARTED_AT="$(iso_now)"
    mkdir -p "$OUT_DIR" || {
        R_ERROR="cannot create out dir: $OUT_DIR"
        log "FAIL: $R_ERROR"
        return 1
    }

    if [[ -z "$PYTHON" ]]; then
        R_ERROR="python3 not found on PATH"
        log "FAIL: $R_ERROR"
        return 1
    fi

    local transcript=""
    if [[ -n "$TRANSCRIPT_FILE" ]]; then
        if [[ ! -f "$TRANSCRIPT_FILE" ]]; then
            R_ERROR="transcript not found: $TRANSCRIPT_FILE"
            log "FAIL: $R_ERROR"
            return 1
        fi
        log "Analyze-only mode: $TRANSCRIPT_FILE"
        transcript="$OUT_DIR/transcript.jsonl"
        normalize_jsonl "$TRANSCRIPT_FILE" "$transcript"
        R_TRANSCRIPT="$transcript"
    else
        if ! command -v opencode >/dev/null 2>&1; then
            R_ERROR="opencode not found on PATH"
            log "FAIL: $R_ERROR"
            return 1
        fi

        TEMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/vtl-lead-e2e-XXXXXXXX")" || {
            R_ERROR="mktemp failed"
            log "FAIL: $R_ERROR"
            return 1
        }
        log "Temp project: $TEMP_ROOT"
        copy_temp_project "$TEMP_ROOT"

        local prompt
        prompt="$(build_prompt)"
        printf '%s' "$prompt" >"$OUT_DIR/prompt.txt"
        printf '%s' "opencode run --agent Verifier-Team-Lead --auto --format json <prompt.txt>" >"$OUT_DIR/command.txt"

        local raw_out="$OUT_DIR/transcript.raw.jsonl"
        local raw_err="$OUT_DIR/stderr.txt"
        log "Running Verifier-Team-Lead E2E (timeout ${TIMEOUT_SEC}s)..."

        local rc=0
        local prev_pwd="$PWD"
        cd "$TEMP_ROOT" || {
            R_ERROR="cannot enter temp project: $TEMP_ROOT"
            log "FAIL: $R_ERROR"
            return 1
        }
        run_opencode "$TEMP_ROOT" "$prompt" "$raw_out" "$raw_err"
        rc=$?
        cd "$prev_pwd" || true
        if [[ "$rc" -eq 124 ]]; then
            R_ERROR="opencode run timed out after ${TIMEOUT_SEC}s"
            log "FAIL: $R_ERROR"
            return 1
        fi

        transcript="$OUT_DIR/transcript.jsonl"
        normalize_jsonl "$raw_out" "$transcript"
        R_TRANSCRIPT="$transcript"

        local state_dir="$TEMP_ROOT/.opencode/state/verifier-team-loop"
        local current="$state_dir/current.json"
        if [[ -f "$current" ]]; then
            local run_id
            run_id="$(python3 - "$current" <<'PY'
import json
import sys

try:
    with open(sys.argv[1], encoding="utf-8") as handle:
        print(json.load(handle).get("run_id", ""))
except Exception:
    print("")
PY
)"
            if [[ -n "$run_id" ]]; then
                local copy_state="$OUT_DIR/run"
                mkdir -p "$copy_state"
                if [[ -d "$state_dir/$run_id" ]]; then
                    cp -R -- "$state_dir/$run_id" "$copy_state/"
                    R_LEDGER="$copy_state/$run_id/ledger.json"
                fi
                cp -f -- "$current" "$copy_state/current.json"
            fi
        fi
    fi

    if [[ ! -f "$SESSION_ORDER" ]]; then
        R_ERROR="session_order.py not found at $SESSION_ORDER"
        log "FAIL: $R_ERROR"
        return 1
    fi

    local so_out="$OUT_DIR/session_order.txt"
    log "session_order.py --mode lead --conditions $CONDITIONS"
    "$PYTHON" "$SESSION_ORDER" --mode lead --transcript "$transcript" --conditions "$CONDITIONS" >"$so_out" 2>&1
    local so_exit=$?
    R_SESSION_ORDER_EXIT="$so_exit"
    cat "$so_out"
    if [[ "$so_exit" -ne 0 ]]; then
        R_ERROR="session_order check failed (exit $so_exit); see $so_out"
        log "FAIL: $R_ERROR"
        return 1
    fi

    R_OK=true
    log "PASS: Lead progress contract holds for $CONDITIONS conditions"
    return 0
}

main
rc=$?
if [[ -z "$R_FINISHED_AT" ]]; then
    R_FINISHED_AT="$(iso_now)"
fi
mkdir -p "$OUT_DIR"
write_result
log "Evidence: $OUT_DIR"
exit "$rc"
