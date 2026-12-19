#!/usr/bin/env bash
# scripts/opencode-housekeeping.sh
# Port of scripts/opencode-housekeeping.ps1 (Windows PowerShell) to Ubuntu/bash.
#
# OpenCode housekeeping: prune old sessions, trim tool-output, rotate log, report sizes.
# Safe-by-default maintenance for an OpenCode installation whose session DB is large.
#
# Steps
#   1. `opencode session list` -> parse session ids + last-updated age defensively.
#   2. `opencode session delete <id>` for sessions older than --max-age-days.
#        --what-if          -> print ids, change nothing.
#        without confirm    -> refuse, exit 0, change nothing (env OPENCODE_HOUSEKEEPING_CONFIRM=1).
#   3. `opencode db "VACUUM"` ONLY when --enable-vacuum is passed (DB can be ~35 GB).
#   4. Trim ~/.local/share/opencode/tool-output to the newest 200 files;
#      rotate log/opencode.log to opencode.log.<yyyyMMdd-HHmmss> when > 500 MB (never delete).
#   5. Report before/after byte sizes and append one PHASE1_END line to supervisor.log.
#
# Nothing destructive runs by accident: every destructive step needs an explicit opt-in.
set -euo pipefail
set -E

# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
SCRIPT_TAG="opencode-housekeeping"
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
DRY_RUN=false
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
VERBOSE=false
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

MAX_AGE_DAYS=14
ENABLE_VACUUM=false
WHAT_IF=false
STATE_DIR="$REPO_ROOT/.opencode/state/supervisor"
OPENCODE_EXE=""

readonly KEEP_NEWEST_FILES=200
readonly LOG_ROTATE_BYTES=$((500 * 1024 * 1024))

usage() {
    cat <<'USAGE'
Usage: opencode-housekeeping.sh [options]

Options:
  --max-age-days N     sessions last updated more than N days ago are delete candidates
                       (default 14, range 0..36500)
  --enable-vacuum      opt in to `opencode db "VACUUM"` (off by default)
  --what-if, --whatif  print every planned action and change nothing
  --state-dir DIR      directory that receives supervisor.log
                       (default: <repo>/.opencode/state/supervisor)
  --opencode-exe PATH  opencode launcher (default: ~/.opencode/bin/opencode, else
                       the first `opencode` on PATH). Never modified by this script.
  -h, --help           show this help

Environment:
  OPENCODE_HOUSEKEEPING_CONFIRM=1   required for any real deletion, VACUUM or log rotation gate

Exit codes: 0 finished (also when refused/partial), 1 opencode executable not found.
USAGE
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --max-age-days) [[ $# -ge 2 ]] || die "--max-age-days requires a value"; MAX_AGE_DAYS="$2"; shift 2 ;;
        --enable-vacuum) ENABLE_VACUUM=true; shift ;;
        --what-if|--whatif) WHAT_IF=true; shift ;;
        --state-dir) [[ $# -ge 2 ]] || die "--state-dir requires a value"; STATE_DIR="$2"; shift 2 ;;
        --opencode-exe) [[ $# -ge 2 ]] || die "--opencode-exe requires a value"; OPENCODE_EXE="$2"; shift 2 ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown argument: $1" ;;
    esac
done

[[ "$MAX_AGE_DAYS" =~ ^[0-9]+$ ]] && (( MAX_AGE_DAYS <= 36500 )) || die "--max-age-days must be 0..36500"

SHARE_ROOT="$HOME/.local/share/opencode"
TOOL_OUTPUT_DIR="$SHARE_ROOT/tool-output"
SNAPSHOT_DIR="$SHARE_ROOT/snapshot"
LOG_DIR="$SHARE_ROOT/log"
LOG_FILE="$LOG_DIR/opencode.log"
DB_PATH="$SHARE_ROOT/opencode.db"
SUPERVISOR_LOG="$STATE_DIR/supervisor.log"

# Windows default was ...\AppData-style path ~/.opencode/bin/opencode.exe; on Ubuntu use
# the same directory layout without the .exe suffix, falling back to PATH.
if [[ -z "$OPENCODE_EXE" ]]; then
    if [[ -e "$HOME/.opencode/bin/opencode" ]]; then
        OPENCODE_EXE="$HOME/.opencode/bin/opencode"
    else
        OPENCODE_EXE="$(command -v opencode 2>/dev/null || printf '%s' "$HOME/.opencode/bin/opencode")"
    fi
fi

# Summary (ordered, mirrors the .ps1 $script:Summary keys)
SUMMARY_KEYS=(status whatif max_age_days sessions_listed sessions_dated sessions_unknown
    delete_candidates deleted delete_failed vacuum vacuum_seconds tool_output_before
    tool_output_after tool_output_files tool_output_removed snapshot_before snapshot_after
    db_before db_after log_rotated_to)
declare -A S=()
S[status]="ok"; S[whatif]="$WHAT_IF"; S[max_age_days]="$MAX_AGE_DAYS"
S[sessions_listed]=0; S[sessions_dated]=0; S[sessions_unknown]=0
S[delete_candidates]=0; S[deleted]=0; S[delete_failed]=0
S[vacuum]="skipped"; S[vacuum_seconds]=0
S[tool_output_before]=0; S[tool_output_after]=0; S[tool_output_files]=0; S[tool_output_removed]=0
S[snapshot_before]=0; S[snapshot_after]=0; S[db_before]=0; S[db_after]=0; S[log_rotated_to]=""

# ── helpers ────────────────────────────────────────────────────────
step() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
dry() { printf '[WHATIF] %s\n' "$*"; }

iso_now() { date +%Y-%m-%dT%H:%M:%S.%3N%:z; }

# dir_bytes PATH — sum of regular file sizes under PATH (0 when missing).
dir_bytes() {
    local p="$1"
    if [[ ! -e "$p" ]]; then printf '0'; return 0; fi
    find "$p" -type f -printf '%s\n' 2>/dev/null | awk '{ s += $1 } END { printf "%d", s + 0 }'
}

# file_bytes PATH — size of a regular file (0 for directories or missing paths).
file_bytes() {
    local p="$1"
    if [[ -d "$p" || ! -e "$p" ]]; then printf '0'; return 0; fi
    stat -c %s -- "$p" 2>/dev/null || printf '0'
}

convert_size() {
    local b="$1"
    if (( b >= 1073741824 )); then awk -v b="$b" 'BEGIN { printf "%.2f GB", b / 1073741824 }'
    elif (( b >= 1048576 )); then awk -v b="$b" 'BEGIN { printf "%.2f MB", b / 1048576 }'
    elif (( b >= 1024 )); then awk -v b="$b" 'BEGIN { printf "%.2f KB", b / 1024 }'
    else printf '%s B' "$b"
    fi
}

# invoke_external EXE TIMEOUT_MS ARGS... — sets EXT_EXIT (-1 not found, -2 timeout), EXT_OUT, EXT_ERR.
# stdin is closed so an interactive prompt cannot hang the caller.
invoke_external() {
    local exe="$1" timeout_ms="$2"; shift 2
    local of ef rc=0 secs
    EXT_EXIT=0; EXT_OUT=""; EXT_ERR=""; EXT_TIMED=false
    if [[ ! -e "$exe" ]]; then
        EXT_EXIT=-1
        EXT_ERR="executable not found: $exe"
        return 0
    fi
    secs=$(( (timeout_ms + 999) / 1000 ))
    of="$(mktemp)"; ef="$(mktemp)"
    timeout --kill-after=5 "$secs" "$exe" "$@" </dev/null >"$of" 2>"$ef" || rc=$?
    EXT_OUT="$(cat "$of")"
    EXT_ERR="$(cat "$ef")"
    rm -f "$of" "$ef"
    if (( rc == 124 || rc == 137 )); then
        EXT_TIMED=true
        EXT_EXIT=-2
        EXT_ERR+=$'\n'"[timeout] exceeded ${timeout_ms}ms"
    else
        EXT_EXIT=$rc
    fi
}

# Session-row parser: one line per "ses_" id, with the last date-like token (or HH:mm = today).
# Output: id|epoch-or-empty|display-or-empty
parse_session_rows() {
    python3 -I -c '
import re, sys, datetime
now = datetime.datetime.now()
ID = re.compile(r"(?<![A-Za-z0-9_])(?P<id>ses_[A-Za-z0-9]{8,})")
DATE = re.compile(r"(?P<y>\d{4})\s*[-./]\s*(?P<m>\d{1,2})\s*[-./]\s*(?P<d>\d{1,2})")
TIME = re.compile(r"(?P<h>\d{1,2}):(?P<mi>\d{2})\b")
for line in sys.stdin.read().splitlines():
    if not line.strip():
        continue
    m = ID.search(line)
    if not m:
        continue
    sid = m.group("id")
    dt = None
    dms = list(DATE.finditer(line))
    if dms:
        g = dms[-1]
        y, mo, d = int(g.group("y")), int(g.group("m")), int(g.group("d"))
        if 2000 <= y <= 2100 and 1 <= mo <= 12 and 1 <= d <= 31:
            try:
                dt = datetime.datetime(y, mo, d, 0, 0, 0)
            except ValueError:
                dt = None
    if dt is None:
        tms = list(TIME.finditer(line))
        if tms:
            g = tms[-1]
            h, mi = int(g.group("h")), int(g.group("mi"))
            if 0 <= h <= 23 and 0 <= mi <= 59:
                dt = datetime.datetime(now.year, now.month, now.day, h, mi, 0)
    if dt is None:
        print(sid + "||")
    else:
        print(sid + "|" + str(int(dt.timestamp())) + "|" + dt.strftime("%Y-%m-%d %H:%M"))
' 2>/dev/null
}

append_supervisor_log() {
    local leaf="$1"
    if ! mkdir -p "$STATE_DIR" 2>/dev/null || ! printf '%s\n' "$leaf" >> "$SUPERVISOR_LOG" 2>/dev/null; then
        printf '[WARN] could not append supervisor.log: %s\n' "$SUPERVISOR_LOG"
    fi
}

# ── Step 0 - preflight (read-only) ─────────────────────────────────
step "housekeeping start  max_age_days=$MAX_AGE_DAYS whatif=$WHAT_IF vacuum=$ENABLE_VACUUM"

if [[ ! -e "$OPENCODE_EXE" ]]; then
    S[status]="error"
    printf '[ERROR] opencode executable not found: %s\n' "$OPENCODE_EXE"
    append_supervisor_log "$(iso_now) PHASE1_END token=HOUSEKEEPING_DONE status=error reason=opencode_exe_missing"
    exit 1
fi

S[tool_output_before]="$(dir_bytes "$TOOL_OUTPUT_DIR")"
S[snapshot_before]="$(dir_bytes "$SNAPSHOT_DIR")"
S[db_before]="$(file_bytes "$DB_PATH")"

step "before: tool-output=$(convert_size "${S[tool_output_before]}") snapshot=$(convert_size "${S[snapshot_before]}") db=$(convert_size "${S[db_before]}")"

# ── Step 1 - list sessions ────────────────────────────────────────
invoke_external "$OPENCODE_EXE" 180000 session list
SESSION_ROWS=()
if (( EXT_EXIT != 0 )); then
    S[status]="partial"
    printf "[WARN] 'session list' failed (exit=%s timedout=%s); skipping prune.\n" "$EXT_EXIT" "$EXT_TIMED"
    if [[ -n "$EXT_ERR" ]]; then printf '[WARN] stderr: %s\n' "$(printf '%s' "$EXT_ERR" | sed -e 's/[[:space:]]*$//')"; fi
else
    parsed="$(printf '%s\n' "$EXT_OUT" | parse_session_rows || true)"
    if [[ -n "$parsed" ]]; then
        while IFS= read -r row; do
            [[ -n "$row" ]] && SESSION_ROWS+=("$row")
        done <<< "$parsed"
    fi
fi

S[sessions_listed]=${#SESSION_ROWS[@]}

if (( EXT_EXIT == 0 && ${#SESSION_ROWS[@]} == 0 )); then
    S[status]="partial"
    printf '[WARN] no session ids could be parsed from `opencode session list`; skipping prune.\n'
fi

# ── Step 2 - delete stale sessions (two safety gates) ──────────────
CUTOFF_EPOCH=$(( $(date +%s) - MAX_AGE_DAYS * 86400 ))
CUTOFF_DISPLAY="$(date -d "@$CUTOFF_EPOCH" +%Y-%m-%d)"
CANDIDATES=()
for row in "${SESSION_ROWS[@]+"${SESSION_ROWS[@]}"}"; do
    IFS="|" read -r sid epoch disp <<< "$row"
    if [[ -z "$epoch" ]]; then
        S[sessions_unknown]=$(( ${S[sessions_unknown]} + 1 ))
        continue
    fi
    S[sessions_dated]=$(( ${S[sessions_dated]} + 1 ))
    if (( epoch < CUTOFF_EPOCH )); then
        CANDIDATES+=("$sid")
        step "candidate $sid  updated~$disp"
    fi
done

S[delete_candidates]=${#CANDIDATES[@]}

if (( ${#CANDIDATES[@]} == 0 )); then
    step "no sessions older than cutoff; nothing to delete."
elif [[ "$WHAT_IF" == true ]]; then
    step "WHATIF: would delete ${#CANDIDATES[@]} session(s) older than $CUTOFF_DISPLAY:"
    for sid in "${CANDIDATES[@]}"; do dry "opencode session delete $sid"; done
elif [[ "${OPENCODE_HOUSEKEEPING_CONFIRM:-}" != "1" ]]; then
    # SAFETY GATE 1: no deletion without explicit confirmation.
    step "REFUSED: ${#CANDIDATES[@]} session(s) are older than $CUTOFF_DISPLAY but OPENCODE_HOUSEKEEPING_CONFIRM != '1'."
    step "Nothing was deleted. Re-run with --what-if to preview, or set OPENCODE_HOUSEKEEPING_CONFIRM=1 to allow deletion."
    S[status]="refused"
else
    for sid in "${CANDIDATES[@]}"; do
        invoke_external "$OPENCODE_EXE" 90000 session delete "$sid"
        if (( EXT_EXIT == 0 )); then
            S[deleted]=$(( ${S[deleted]} + 1 ))
            step "deleted $sid"
        else
            S[delete_failed]=$(( ${S[delete_failed]} + 1 ))
            S[status]="partial"
            printf '[WARN] delete failed for %s (exit=%s) %s\n' "$sid" "$EXT_EXIT" "$(printf '%s' "$EXT_ERR" | sed -e 's/[[:space:]]*$//')"
        fi
    done
fi

# ── Step 3 - VACUUM (opt-in only; DB can be very large) ────────────
if [[ "$ENABLE_VACUUM" != true ]]; then
    step "vacuum skipped (--enable-vacuum not set)."
    S[vacuum]="skipped"
elif [[ "$WHAT_IF" == true ]]; then
    dry 'opencode db "VACUUM"  (would take minutes on a large database)'
    S[vacuum]="whatif"
elif [[ "${OPENCODE_HOUSEKEEPING_CONFIRM:-}" != "1" ]]; then
    # SAFETY GATE 1 also covers VACUUM.
    step "REFUSED: --enable-vacuum requested but OPENCODE_HOUSEKEEPING_CONFIRM != '1'. VACUUM not run."
    S[vacuum]="refused"
else
    step "running VACUUM (this can take many minutes on a large database)..."
    vac_start="$(date +%s%N)"
    invoke_external "$OPENCODE_EXE" 7200000 db VACUUM
    vac_end="$(date +%s%N)"
    S[vacuum_seconds]="$(awk -v a="$vac_start" -v b="$vac_end" 'BEGIN { printf "%.1f", (b - a) / 1000000000 }')"
    if (( EXT_EXIT == 0 )) && [[ "$EXT_TIMED" != true ]]; then
        S[vacuum]="done"
        step "VACUUM done in ${S[vacuum_seconds]}s"
    else
        S[vacuum]="failed"
        S[status]="partial"
        printf '[WARN] VACUUM failed (exit=%s timedout=%s) %s\n' "$EXT_EXIT" "$EXT_TIMED" "$(printf '%s' "$EXT_ERR" | sed -e 's/[[:space:]]*$//')"
    fi
fi

# ── Step 4a - trim tool-output to newest N files ───────────────────
if [[ ! -d "$TOOL_OUTPUT_DIR" ]]; then
    step "tool-output missing; nothing to trim."
else
    mapfile -d '' -t TOOL_RECORDS < <(find "$TOOL_OUTPUT_DIR" -type f -printf '%T@\t%p\0' 2>/dev/null | sort -z -t $'\t' -k1,1gr)
    S[tool_output_files]=${#TOOL_RECORDS[@]}

    if (( ${#TOOL_RECORDS[@]} <= KEEP_NEWEST_FILES )); then
        step "tool-output has ${#TOOL_RECORDS[@]} file(s); under keep limit $KEEP_NEWEST_FILES."
    else
        VICTIMS=("${TOOL_RECORDS[@]:$KEEP_NEWEST_FILES}")
        step "tool-output trim: ${#TOOL_RECORDS[@]} file(s), keeping newest $KEEP_NEWEST_FILES, removing ${#VICTIMS[@]}."

        trim_allowed=false
        if [[ "$WHAT_IF" == true || "${OPENCODE_HOUSEKEEPING_CONFIRM:-}" == "1" ]]; then trim_allowed=true; fi

        if [[ "$trim_allowed" != true ]]; then
            # SAFETY GATE 1 covers the tool-output trim too: deleting is deleting.
            step "REFUSED: would remove ${#VICTIMS[@]} tool-output file(s) but OPENCODE_HOUSEKEEPING_CONFIRM != '1'. Trim skipped."
            if [[ "${S[status]}" == "ok" ]]; then S[status]="refused"; fi
        elif [[ "$WHAT_IF" == true ]]; then
            for rec in "${VICTIMS[@]}"; do
                dry "remove file ${rec#*$'\t'}"
            done
        else
            for rec in "${VICTIMS[@]}"; do
                victim="${rec#*$'\t'}"
                if rm -- "$victim" 2>/dev/null; then
                    S[tool_output_removed]=$(( ${S[tool_output_removed]} + 1 ))
                else
                    printf '[WARN] could not remove %s\n' "$victim"
                fi
            done
        fi

        if [[ "$trim_allowed" == true && "$WHAT_IF" != true ]]; then
            # remove now-empty directories, deepest first (never the tool-output root itself)
            while IFS= read -r -d '' d; do
                rmdir -- "$d" 2>/dev/null || true
            done < <(find "$TOOL_OUTPUT_DIR" -mindepth 1 -type d -print0 2>/dev/null | sort -z -r)
        fi
    fi
fi

# ── Step 4b - rotate opencode.log when > 500 MB (rename only, never delete) ──
log_bytes="$(file_bytes "$LOG_FILE")"
if (( log_bytes <= 0 )); then
    step "opencode.log absent or empty; nothing to rotate."
elif (( log_bytes <= LOG_ROTATE_BYTES )); then
    step "opencode.log = $(convert_size "$log_bytes"); under rotate threshold 500 MB."
else
    stamp="$(date +%Y%m%d-%H%M%S)"
    target="$LOG_FILE.$stamp"
    if [[ "$WHAT_IF" == true ]]; then
        dry "rename $LOG_FILE -> $target"
    else
        if mv -f -- "$LOG_FILE" "$target" 2>/dev/null; then
            S[log_rotated_to]="$target"
            step "rotated log ($(convert_size "$log_bytes")) -> $target"
        else
            S[status]="partial"
            printf '[WARN] log rotation failed: %s\n' "$LOG_FILE"
        fi
    fi
fi

# ── Step 5 - after sizes + supervisor log line ─────────────────────
S[tool_output_after]="$(dir_bytes "$TOOL_OUTPUT_DIR")"
S[snapshot_after]="$(dir_bytes "$SNAPSHOT_DIR")"
S[db_after]="$(file_bytes "$DB_PATH")"

step "after: tool-output=$(convert_size "${S[tool_output_after]}") snapshot=$(convert_size "${S[snapshot_after]}") db=$(convert_size "${S[db_after]}")"

log_line="PHASE1_END token=HOUSEKEEPING_DONE status=${S[status]}"
log_line+=" whatif=$(printf '%s' "${S[whatif]}" | tr '[:upper:]' '[:lower:]')"
log_line+=" max_age_days=${S[max_age_days]}"
log_line+=" listed=${S[sessions_listed]} dated=${S[sessions_dated]} unknown_age=${S[sessions_unknown]}"
log_line+=" candidates=${S[delete_candidates]} deleted=${S[deleted]} delete_failed=${S[delete_failed]}"
log_line+=" vacuum=${S[vacuum]} vacuum_seconds=${S[vacuum_seconds]}"
log_line+=" tool_output_before=${S[tool_output_before]} tool_output_after=${S[tool_output_after]}"
log_line+=" tool_output_files=${S[tool_output_files]} tool_output_removed=${S[tool_output_removed]}"
log_line+=" snapshot_before=${S[snapshot_before]} snapshot_after=${S[snapshot_after]}"
log_line+=" db_before=${S[db_before]} db_after=${S[db_after]}"
log_line+=" log_rotated_to=${S[log_rotated_to]}"

append_supervisor_log "$(iso_now) $log_line"

printf '\n--- summary ---\n'
for key in "${SUMMARY_KEYS[@]}"; do
    printf '%-20s %s\n' "$key" "${S[$key]}"
done
printf 'supervisor log      %s\n' "$SUPERVISOR_LOG"

exit 0
