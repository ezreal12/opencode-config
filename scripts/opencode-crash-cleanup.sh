#!/usr/bin/env bash
# scripts/opencode-crash-cleanup.sh
# Port of scripts/opencode-crash-cleanup.ps1 (Windows PowerShell) to Ubuntu/bash.
#
# Post-crash cleanup for a dead OpenCode supervisor child.
# Phases (all logged to <STATE_DIR>/supervisor.log as "<ISO8601> <TOKEN> [k=v ...]"):
#   ORPHANS      kill the child process group recorded in <STATE_DIR>/child.env (identity
#                checked), fall back to the ppid tree of --dead-pid; verify none survive
#   GITLOCK      remove only stale index.lock files under the OpenCode snapshot dir
#   TRIM         shrink opencode.stdout.log / opencode.stderr.log above 50 MB to last 5 MB
#   BIGLOG       report (never delete) opencode.log when it is above 500 MB
#   PHASE1_END   echo checkpoint.json sessionId + lastCompletedTool, plus counts
#   RECLAIM      inventory <STATE_DIR>/logs, <STATE_DIR>/tool-output (when present) and the
#                read-only reference ~/.local/share/opencode/tool-output; print one JSON
#                object with per-root file/byte counts and the reclaimable subset.
#                Nothing is deleted unless --apply is passed.
#
# Options:
#   --dead-pid N          pid of the dead supervisor child (required)
#   --project-dir DIR     project the supervisor runs against (required)
#   --state-dir DIR       supervisor state dir (default: <repo>/.opencode/state/supervisor)
#   --dry-run             report only for ORPHANS/GITLOCK/TRIM; nothing killed or removed
#   --retention-days N    age cutoff in days for "reclaimable" (default 30, 0..36500)
#   --what-if             simulate: JSON is still printed, deleted stays 0 (alias --whatif)
#   --apply               actually delete aged files under <STATE_DIR>/logs and
#                         <STATE_DIR>/tool-output (the reference root is never touched)
#   --json-only           suppress host echo of log lines (log file is still written)
#
# Output (stdout, one JSON object):
#   {"roots":[{"path","exists","files","bytes","reclaimableFiles","reclaimableBytes"}],
#    "totalReclaimableBytes":N,"deleted":N,"dryRun":bool}
#
# Exit codes:
#   0  success (also with --dry-run; nothing was killed or removed)
#   1  unexpected error
#   2  descendants of --dead-pid are still alive after the kill step (non-dry-run only)
#
# Safety:
#   - Never touches opencode source, the opencode binary, or any non-lock file.
#   - Enumeration uses a process snapshot and every loop is bounded by a ~25 s budget.
#   - Linux note: when the dead pid has already exited, its children are re-parented
#     (to init or a subreaper), so the ppid walk finds no orphans. See the report.
set -euo pipefail
set -E

# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
SCRIPT_TAG="opencode-crash-cleanup"
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
DRY_RUN=false
# shellcheck disable=SC2034 # read by lib/common.sh (log/run helpers)
VERBOSE=false
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

DEAD_PID=""
PROJECT_DIR=""
STATE_DIR="$REPO_ROOT/.opencode/state/supervisor"
RETENTION_DAYS=30
WHAT_IF=false
APPLY=false
JSON_ONLY=false
ORPHANS_ONLY=false

readonly MAX_BUDGET_SEC=25
readonly TRIM_THRESHOLD_BYTES=$((50 * 1024 * 1024))
readonly TRIM_KEEP_BYTES=$((5 * 1024 * 1024))
readonly BIGLOG_THRESHOLD_BYTES=$((500 * 1024 * 1024))

usage() {
    cat <<'USAGE'
Usage: opencode-crash-cleanup.sh --dead-pid N --project-dir DIR [options]

Post-crash cleanup: kill orphans of a dead supervisor child, remove stale git
index.lock files, trim oversized opencode stdout/stderr logs, report the big
opencode.log, and inventory reclaimable state files (report-only by default).

Required:
  --dead-pid N            pid of the dead supervisor child
  --project-dir DIR       project directory

Options:
  --state-dir DIR         supervisor state dir (default: <repo>/.opencode/state/supervisor)
  --dry-run               do not kill or trim; inventory still runs
  --retention-days N      reclaimable age cutoff in days (default 30, 0..36500)
  --what-if, --whatif     simulate reclaim (JSON printed, deleted stays 0)
  --apply                 delete aged files under logs/ and tool-output/ only
  --json-only             suppress log echo (log file is still written)
  --orphans-only          run only the ORPHANS phase (used by opencode-supervisor-start.sh stop)
  -h, --help              show this help

Exit codes: 0 ok, 1 unexpected error, 2 orphans still alive after kill.
USAGE
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dead-pid) [[ $# -ge 2 ]] || die "--dead-pid requires a value"; DEAD_PID="$2"; shift 2 ;;
        --project-dir) [[ $# -ge 2 ]] || die "--project-dir requires a value"; PROJECT_DIR="$2"; shift 2 ;;
        --state-dir) [[ $# -ge 2 ]] || die "--state-dir requires a value"; STATE_DIR="$2"; shift 2 ;;
        --retention-days) [[ $# -ge 2 ]] || die "--retention-days requires a value"; RETENTION_DAYS="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --what-if|--whatif) WHAT_IF=true; shift ;;
        --apply) APPLY=true; shift ;;
        --json-only) JSON_ONLY=true; shift ;;
        --orphans-only) ORPHANS_ONLY=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) usage >&2; die "unknown argument: $1" ;;
    esac
done

[[ -n "$DEAD_PID" ]] || { usage >&2; die "--dead-pid is required"; }
[[ "$DEAD_PID" =~ ^[0-9]+$ ]] || die "--dead-pid must be a positive integer"
[[ -n "$PROJECT_DIR" ]] || { usage >&2; die "--project-dir is required"; }
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] && (( RETENTION_DAYS <= 36500 )) || die "--retention-days must be 0..36500"

LOG_PATH="$STATE_DIR/supervisor.log"
SHARE_ROOT="$HOME/.local/share/opencode"
SNAPSHOT_ROOT="$SHARE_ROOT/snapshot"
BIGLOG_PATH="$SHARE_ROOT/log/opencode.log"
REFERENCE_TOOL_OUTPUT="$SHARE_ROOT/tool-output"
START_SEC="$SECONDS"
SCRATCH="$(mktemp -d)"
trap 'rm -rf "$SCRATCH"' EXIT

# ── supervisor.log writer ("<ISO8601> <TOKEN> [k=v ...]", keys sorted) ──
iso_now() { date +%Y-%m-%dT%H:%M:%S.%3N%:z; }

# sup_log TOKEN k=v...  — appends to supervisor.log and echoes unless --json-only.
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
        [[ "$JSON_ONLY" == true ]] || printf '%s\n' "$line"
    else
        printf 'LOG_FAIL %s\n' "$line"
    fi
}

# ── JSON helpers (pure bash; no external dependency) ──────────────
json_str() {
    local s="$1"
    s="$(printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037\177')"
    s="${s//\\/\\\\}"
    s="${s//\"/\\\"}"
    s="${s//$'\n'/\\n}"
    s="${s//$'\t'/\\t}"
    s="${s//$'\r'/\\r}"
    printf '"%s"' "$s"
}
json_num() { if [[ "$1" =~ ^-?[0-9]+$ ]]; then printf '%s' "$1"; else printf 'null'; fi; }
json_bool() { if [[ "$1" == true ]]; then printf 'true'; else printf 'false'; fi; }

# ── process helpers (snapshot-based; never blocks on a handle) ───
declare -A PROC_KIDS=()

proc_running() {
    local p="$1" st
    [[ -r "/proc/$p/stat" ]] || return 1
    st="$(sed -e 's/^.*) //' "/proc/$p/stat" 2>/dev/null | cut -d' ' -f1)"
    [[ -n "$st" && "$st" != Z && "$st" != X ]]
}

snapshot_processes() {
    PROC_KIDS=()
    local pid ppid
    while read -r pid ppid _comm _args; do
        [[ -n "$pid" ]] || continue
        PROC_KIDS[$ppid]+="$pid "
    done < <(ps -eww -o pid=,ppid=,comm=,args= 2>/dev/null || true)
}

# descendants_of ROOT — sets DESC_OUT (array of pids, BFS order, root excluded).
descendants_of() {
    local root="$1" cur kid i=0 n=0
    local -a queue=("$root")
    local seen=" $root "
    DESC_OUT=()
    while (( i < ${#queue[@]} && n < 8192 )); do
        cur="${queue[$i]}"
        i=$((i + 1)); n=$((n + 1))
        for kid in ${PROC_KIDS[$cur]:-}; do
            if [[ "$seen" != *" $kid "* ]]; then
                seen+="$kid "
                DESC_OUT+=("$kid")
                queue+=("$kid")
            fi
        done
    done
}

# ── ORPHANS ────────────────────────────────────────────────────────
# Primary source: <STATE_DIR>/child.env (written by opencode-supervisor.sh): child PID,
# PGID (== child PID when the child led its own group) and the child's /proc start time.
# A record is used only when --dead-pid is the recorded supervisor or child PID AND the
# recorded identity still matches (start time + exe path in cmdline). Otherwise nothing
# is signalled. Fallback: the ppid walk below (skipped while --dead-pid is still alive,
# because then the PID may have been reused and its children are not ours to judge).
ORPHANS_FOUND=0; ORPHANS_ALIVE_BEFORE=0; ORPHANS_KILLED=0; ORPHANS_REMAINING=0
ORPHAN_SOURCE=none; ORPHAN_IDENTITY=absent; ORPHAN_FALLBACK=none
ORPHAN_CHILD_PID=0; ORPHAN_PGID=0
ORPHAN_GROUP_FOUND=0; ORPHAN_GROUP_ALIVE=0; ORPHAN_GROUP_KILLED=0; ORPHAN_GROUP_REMAINING=0
REC_SUP_PID=""; REC_CHILD_PID=""; REC_PGID=""; REC_START=""; REC_MARKER=""

# load_child_record — parses child.env as key=value lines (no eval). 1 when absent.
load_child_record() {
    local file="$STATE_DIR/child.env" k v
    [[ -f "$file" ]] || return 1
    REC_SUP_PID=""; REC_CHILD_PID=""; REC_PGID=""; REC_START=""; REC_MARKER=""
    while IFS='=' read -r k v; do
        case "$k" in
            supervisor_pid) REC_SUP_PID="$v" ;;
            child_pid) REC_CHILD_PID="$v" ;;
            child_pgid) REC_PGID="$v" ;;
            child_start) REC_START="$v" ;;
            child_marker) REC_MARKER="$v" ;;
        esac
    done < "$file"
    return 0
}

# proc_start_of PID — /proc starttime (clock ticks since boot), empty when gone.
proc_start_of() {
    [[ -r "/proc/$1/stat" ]] || return 0
    sed -e 's/^.*) //' "/proc/$1/stat" 2>/dev/null | awk '{ print $20 }' || true
}

# proc_cmd_has PID MARKER — the process cmdline contains MARKER (fixed string).
proc_cmd_has() {
    local p="$1" m="$2"
    [[ -n "$m" && -r "/proc/$p/cmdline" ]] || return 1
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -Fq -- "$m"
}

# group_members_of PGID — non-zombie pids whose process group is PGID.
group_members_of() {
    ps -eo pid=,pgid=,stat= 2>/dev/null | awk -v g="$1" '$2 == g && $3 !~ /^[ZX]/ { print $1 }' || true
}

# count_lines TEXT — number of non-empty lines.
count_lines() {
    local n=0 line
    while IFS= read -r line; do
        if [[ -n "$line" ]]; then n=$((n + 1)); fi
    done <<<"$1"
    echo "$n"
}

# kill_group PGID — SIGTERM the group, bounded wait (5 s), SIGKILL survivors.
kill_group() {
    local g="$1" i
    kill -TERM -- "-$g" 2>/dev/null || true
    for (( i = 0; i < 25; i++ )); do
        if [[ -z "$(group_members_of "$g")" ]]; then return 0; fi
        sleep 0.2
    done
    kill -KILL -- "-$g" 2>/dev/null || true
    sleep 0.2
    return 0
}

# record_orphan_kill <dead_pid> <dry> — identity-checked group kill from child.env.
# Sets ORPHAN_SOURCE / ORPHAN_IDENTITY / ORPHAN_CHILD_PID / ORPHAN_PGID and ORPHAN_GROUP_*.
record_orphan_kill() {
    local dead="$1" dry="$2" target="" members n
    ORPHAN_SOURCE=record
    if ! load_child_record; then
        ORPHAN_SOURCE=none; ORPHAN_IDENTITY=no-record
        return 0
    fi
    if [[ "$dead" != "$REC_SUP_PID" && "$dead" != "$REC_CHILD_PID" ]]; then
        ORPHAN_SOURCE=none; ORPHAN_IDENTITY=not-recorded
        return 0
    fi
    if [[ ! "$REC_CHILD_PID" =~ ^[0-9]+$ ]] || (( REC_CHILD_PID <= 1 )); then
        ORPHAN_IDENTITY=invalid-record
        return 0
    fi
    ORPHAN_CHILD_PID="$REC_CHILD_PID"
    ORPHAN_PGID="$REC_PGID"

    if proc_running "$REC_CHILD_PID"; then
        if [[ -n "$REC_START" && "$(proc_start_of "$REC_CHILD_PID")" == "$REC_START" ]] \
            && proc_cmd_has "$REC_CHILD_PID" "$REC_MARKER"; then
            ORPHAN_IDENTITY=match
        else
            # PID now belongs to another process: never signal it or a group it leads.
            ORPHAN_IDENTITY=mismatch
            return 0
        fi
    else
        ORPHAN_IDENTITY=leader-gone
        # A live process whose PID equals the recorded PGID means that number was reused
        # for an unrelated process, so the group cannot be trusted.
        if [[ "$REC_PGID" =~ ^[0-9]+$ ]] && (( REC_PGID > 1 )) && proc_running "$REC_PGID"; then
            ORPHAN_IDENTITY=pgid-reused
            return 0
        fi
    fi

    if [[ "$REC_PGID" == "$REC_CHILD_PID" ]]; then
        target="$REC_PGID"
    fi

    if [[ -n "$target" ]]; then
        members="$(group_members_of "$target")"
        n="$(count_lines "$members")"
        ORPHAN_GROUP_FOUND=$n; ORPHAN_GROUP_ALIVE=$n
        if [[ "$dry" != true ]] && (( n > 0 )); then
            kill_group "$target"
        fi
        members="$(group_members_of "$target")"
        ORPHAN_GROUP_REMAINING="$(count_lines "$members")"
        if [[ "$dry" != true ]]; then
            ORPHAN_GROUP_KILLED=$(( n - ORPHAN_GROUP_REMAINING ))
        fi
    elif [[ "$ORPHAN_IDENTITY" == match ]]; then
        # Identity matches but the child has no group of its own: signal the child only.
        ORPHAN_GROUP_FOUND=1; ORPHAN_GROUP_ALIVE=1
        if [[ "$dry" != true ]]; then
            kill -TERM "$REC_CHILD_PID" 2>/dev/null || true
            for (( n = 0; n < 25; n++ )); do
                if ! proc_running "$REC_CHILD_PID"; then break; fi
                sleep 0.2
            done
            if proc_running "$REC_CHILD_PID"; then
                kill -KILL "$REC_CHILD_PID" 2>/dev/null || true
            fi
        fi
        if proc_running "$REC_CHILD_PID"; then ORPHAN_GROUP_REMAINING=1; else ORPHAN_GROUP_REMAINING=0; ORPHAN_GROUP_KILLED=1; fi
    fi
    return 0
}

# invoke_orphan_kill <dead_pid> <dry> — record first, ppid walk as fallback.
invoke_orphan_kill() {
    local root="$1" dry="$2"
    local p_found=0 p_alive=0 p_killed=0 p_rem=0
    ORPHAN_SOURCE=none; ORPHAN_IDENTITY=absent; ORPHAN_FALLBACK=none
    ORPHAN_CHILD_PID=0; ORPHAN_PGID=0
    ORPHAN_GROUP_FOUND=0; ORPHAN_GROUP_ALIVE=0; ORPHAN_GROUP_KILLED=0; ORPHAN_GROUP_REMAINING=0

    record_orphan_kill "$root" "$dry"

    if proc_running "$root"; then
        ORPHAN_FALLBACK=skipped-root-alive
    else
        ORPHAN_FALLBACK="ppid-walk"
        ppid_walk_kill "$root" "$dry"
        p_found=$ORPHANS_FOUND; p_alive=$ORPHANS_ALIVE_BEFORE
        p_killed=$ORPHANS_KILLED; p_rem=$ORPHANS_REMAINING
    fi

    ORPHANS_FOUND=$(( ORPHAN_GROUP_FOUND + p_found ))
    ORPHANS_ALIVE_BEFORE=$(( ORPHAN_GROUP_ALIVE + p_alive ))
    ORPHANS_KILLED=$(( ORPHAN_GROUP_KILLED + p_killed ))
    ORPHANS_REMAINING=$(( ORPHAN_GROUP_REMAINING + p_rem ))
}

# ppid_walk_kill <root> <dry> — fallback: descendants of ROOT by ppid (sets ORPHANS_*).
ppid_walk_kill() {
    local root="$1" dry="$2" pid alive=0 killed=0 remaining=0
    local -a targets=() alive_list=()
    snapshot_processes
    descendants_of "$root"
    targets=("${DESC_OUT[@]+"${DESC_OUT[@]}"}")
    for pid in "${targets[@]+"${targets[@]}"}"; do
        if proc_running "$pid"; then alive_list+=("$pid"); fi
    done
    alive=${#alive_list[@]}

    if [[ "$dry" != true ]]; then
        for pid in "${alive_list[@]+"${alive_list[@]}"}"; do
            if (( SECONDS - START_SEC > MAX_BUDGET_SEC )); then break; fi
            if [[ "$pid" == "$$" ]]; then continue; fi
            if kill -KILL "$pid" 2>/dev/null; then killed=$((killed + 1)); fi
        done
        sleep 0.25
    fi

    snapshot_processes
    descendants_of "$root"
    for pid in "${DESC_OUT[@]+"${DESC_OUT[@]}"}"; do
        if proc_running "$pid"; then remaining=$((remaining + 1)); fi
    done

    ORPHANS_FOUND=${#targets[@]}
    ORPHANS_ALIVE_BEFORE=$alive
    ORPHANS_KILLED=$killed
    ORPHANS_REMAINING=$remaining
}

# ── GITLOCK ────────────────────────────────────────────────────────
GITLOCK_FOUND=0; GITLOCK_REMOVED=0

invoke_git_lock_cleanup() {
    local dry="$1" d1 repo cand
    local -a locks=()
    GITLOCK_FOUND=0; GITLOCK_REMOVED=0
    if [[ ! -d "$SNAPSHOT_ROOT" ]]; then return 0; fi

    while IFS= read -r -d '' d1; do
        if (( SECONDS - START_SEC > MAX_BUDGET_SEC )); then break; fi
        while IFS= read -r -d '' repo; do
            for cand in "$repo/index.lock" "$repo/.git/index.lock"; do
                if [[ -f "$cand" ]]; then
                    local seen_lock=false l
                    for l in "${locks[@]+"${locks[@]}"}"; do
                        if [[ "$l" == "$cand" ]]; then seen_lock=true; break; fi
                    done
                    if [[ "$seen_lock" == false ]]; then locks+=("$cand"); fi
                fi
            done
        done < <(find "$d1" -mindepth 1 -maxdepth 1 -type d -print0 2>/dev/null)
    done < <(find "$SNAPSHOT_ROOT" -mindepth 1 -maxdepth 1 -type d -print0 2>/dev/null)

    for cand in "${locks[@]+"${locks[@]}"}"; do
        GITLOCK_FOUND=$((GITLOCK_FOUND + 1))
        if [[ "$dry" == true ]]; then continue; fi
        if rm -f -- "$cand" 2>/dev/null && [[ ! -e "$cand" ]]; then
            GITLOCK_REMOVED=$((GITLOCK_REMOVED + 1))
        fi
    done
}

# ── TRIM ───────────────────────────────────────────────────────────
TRIM_SIZE=0; TRIM_DONE=false

# trim_if_oversized PATH DRY — shrinks PATH to its last TRIM_KEEP_BYTES when above threshold.
trim_if_oversized() {
    local path="$1" dry="$2" size keep tmp
    TRIM_SIZE=0; TRIM_DONE=false
    if [[ ! -f "$path" ]]; then return 0; fi
    size="$(stat -c %s -- "$path")"
    TRIM_SIZE=$size
    if (( size <= TRIM_THRESHOLD_BYTES )); then return 0; fi
    if [[ "$dry" == true ]]; then return 0; fi

    keep=$(( size < TRIM_KEEP_BYTES ? size : TRIM_KEEP_BYTES ))
    tmp="$path.trim.tmp"
    tail -c "$keep" -- "$path" > "$tmp"
    mv -f -- "$tmp" "$path"
    TRIM_DONE=true
}

# ── INVENTORY ──────────────────────────────────────────────────────
INV_EXISTS=false; INV_FILES=0; INV_BYTES=0; INV_RECL_FILES=0; INV_RECL_BYTES=0

# inventory_dir PATH RETENTION READONLY AGED_LIST_FILE
# Aged-file list (NUL-separated) is written only when READONLY is false.
inventory_dir() {
    local path="$1" retention="$2" readonly_flag="$3" aged_file="$4"
    local rec size rest mtime file cutoff
    INV_EXISTS=false; INV_FILES=0; INV_BYTES=0; INV_RECL_FILES=0; INV_RECL_BYTES=0
    : > "$aged_file"
    if [[ ! -d "$path" ]]; then return 0; fi
    INV_EXISTS=true
    cutoff=$(( $(date +%s) - retention * 86400 ))
    while IFS= read -r -d '' rec; do
        size="${rec%%$'\t'*}"
        rest="${rec#*$'\t'}"
        mtime="${rest%%$'\t'*}"
        file="${rest#*$'\t'}"
        mtime="${mtime%%.*}"
        INV_FILES=$((INV_FILES + 1))
        INV_BYTES=$((INV_BYTES + size))
        if (( mtime < cutoff )); then
            if [[ "$readonly_flag" != true ]]; then
                INV_RECL_FILES=$((INV_RECL_FILES + 1))
                INV_RECL_BYTES=$((INV_RECL_BYTES + size))
                printf '%s\0' "$file" >> "$aged_file"
            fi
        fi
    done < <(find "$path" -type f -printf '%s\t%T@\t%p\0' 2>/dev/null)
}

# ── CHECKPOINT ─────────────────────────────────────────────────────
CKPT_PRESENT=false; CKPT_SESSION=""; CKPT_LAST=""

get_checkpoint_info() {
    local ckpt="$STATE_DIR/checkpoint.json"
    CKPT_PRESENT=false; CKPT_SESSION=""; CKPT_LAST=""
    if [[ ! -f "$ckpt" ]]; then return 0; fi
    CKPT_PRESENT=true
    local parsed
    parsed="$(python3 -I -c '
import json, sys
try:
    obj = json.load(open(sys.argv[1], encoding="utf-8"))
except Exception:
    sys.exit(0)
if not isinstance(obj, dict):
    sys.exit(0)
def pick(*names):
    for n in names:
        if n in obj and obj[n] is not None:
            return str(obj[n])
    return ""
sys.stdout.write(pick("sessionId", "session_id") + "\t" + pick("lastCompletedTool", "lastCompleted") + "\n")
' "$ckpt" 2>/dev/null || true)"
    CKPT_SESSION="${parsed%%$'\t'*}"
    CKPT_LAST="${parsed#*$'\t'}"
    CKPT_LAST="${CKPT_LAST%$'\n'}"
    if [[ "$parsed" != *$'\t'* ]]; then CKPT_LAST=""; fi
}

# ── main ───────────────────────────────────────────────────────────
main() {
    local dry=false reclaim_dry=true deleted=0 total_reclaimable=0
    local inv_roots_json="" sep="" aged_logs aged_tool aged_ref path
    if [[ "$DRY_RUN" == true ]]; then dry=true; fi
    mkdir -p "$STATE_DIR"

    sup_log CLEANUP_START "deadPid=$DEAD_PID" "projectDir=$PROJECT_DIR" "stateDir=$STATE_DIR" "dryRun=$dry"

    invoke_orphan_kill "$DEAD_PID" "$dry"
    sup_log ORPHANS "deadPid=$DEAD_PID" "descendantsFound=$ORPHANS_FOUND" \
        "aliveBefore=$ORPHANS_ALIVE_BEFORE" "orphansKilled=$ORPHANS_KILLED" \
        "orphansRemaining=$ORPHANS_REMAINING" "dryRun=$dry" \
        "recordSource=$ORPHAN_SOURCE" "recordIdentity=$ORPHAN_IDENTITY" \
        "fallback=$ORPHAN_FALLBACK" "childPid=$ORPHAN_CHILD_PID" "pgid=$ORPHAN_PGID"

    if [[ "$ORPHANS_ONLY" == true ]]; then
        if [[ "$DRY_RUN" != true ]] && (( ORPHANS_REMAINING > 0 )); then exit 2; fi
        exit 0
    fi

    invoke_git_lock_cleanup "$dry"
    sup_log GITLOCK "root=$SNAPSHOT_ROOT" "locksFound=$GITLOCK_FOUND" \
        "locksRemoved=$GITLOCK_REMOVED" "dryRun=$dry"

    local trimmed_count=0 trimmed_bytes=0 name cand
    for name in opencode.stdout.log opencode.stderr.log; do
        cand=""
        for path in "$STATE_DIR/$name" "$PROJECT_DIR/$name" "$PROJECT_DIR/.opencode/$name"; do
            if [[ -f "$path" ]]; then cand="$path"; break; fi
        done
        if [[ -z "$cand" ]]; then
            sup_log TRIM "file=$name" "exists=false" "dryRun=$dry"
            continue
        fi
        trim_if_oversized "$cand" "$dry"
        if [[ "$TRIM_DONE" == true ]]; then
            trimmed_count=$((trimmed_count + 1))
            trimmed_bytes=$((trimmed_bytes + TRIM_SIZE))
        fi
        sup_log TRIM "file=$cand" "sizeBytes=$TRIM_SIZE" "trimmed=$TRIM_DONE" "dryRun=$dry"
    done
    sup_log TRIM_SUMMARY "filesTrimmed=$trimmed_count" "bytesBefore=$trimmed_bytes" "dryRun=$dry"

    if [[ -f "$BIGLOG_PATH" ]]; then
        local big_size big_over big_mb
        big_size="$(stat -c %s -- "$BIGLOG_PATH")"
        big_over=false
        if (( big_size > BIGLOG_THRESHOLD_BYTES )); then big_over=true; fi
        big_mb="$(awk -v b="$big_size" 'BEGIN { printf "%.2f", b / 1048576 }')"
        sup_log BIGLOG "path=$BIGLOG_PATH" "sizeBytes=$big_size" "sizeMB=$big_mb" "over500MB=$big_over"
    else
        sup_log BIGLOG "path=$BIGLOG_PATH" "exists=false"
    fi

    get_checkpoint_info
    sup_log PHASE1_END "phase=crash-cleanup" "sessionId=$CKPT_SESSION" "lastCompleted=$CKPT_LAST" \
        "checkpointPresent=$CKPT_PRESENT" "orphansKilled=$ORPHANS_KILLED" \
        "orphansRemaining=$ORPHANS_REMAINING" "locksRemoved=$GITLOCK_REMOVED" "dryRun=$dry"

    local retention_cut="$RETENTION_DAYS"
    aged_logs="$SCRATCH/aged-logs"; aged_tool="$SCRATCH/aged-tool"; aged_ref="$SCRATCH/aged-ref"

    # Roots in the same order as the .ps1: logs, tool-output, reference (read-only).
    local -a root_paths=("$STATE_DIR/logs" "$STATE_DIR/tool-output" "$REFERENCE_TOOL_OUTPUT")
    local -a root_readonly=(false false true)
    local -a root_aged=("$aged_logs" "$aged_tool" "$aged_ref")
    local -a root_json=()
    local idx

    for idx in 0 1 2; do
        inventory_dir "${root_paths[$idx]}" "$retention_cut" "${root_readonly[$idx]}" "${root_aged[$idx]}"
        root_json+=("$(printf '{"path":%s,"exists":%s,"files":%s,"bytes":%s,"reclaimableFiles":%s,"reclaimableBytes":%s}' \
            "$(json_str "${root_paths[$idx]}")" "$(json_bool "$INV_EXISTS")" "$INV_FILES" "$INV_BYTES" \
            "$INV_RECL_FILES" "$INV_RECL_BYTES")")
        sup_log RECLAIM_ROOT "path=${root_paths[$idx]}" "exists=$INV_EXISTS" "files=$INV_FILES" \
            "bytes=$INV_BYTES" "reclaimableFiles=$INV_RECL_FILES" "reclaimableBytes=$INV_RECL_BYTES" \
            "retentionDays=$retention_cut" "readOnly=${root_readonly[$idx]}"
        total_reclaimable=$((total_reclaimable + INV_RECL_BYTES))
    done

    if [[ "$APPLY" == true && "$WHAT_IF" != true && "$DRY_RUN" != true ]]; then
        reclaim_dry=false
    fi

    if [[ "$reclaim_dry" == false ]]; then
        local f
        for idx in 0 1; do
            [[ -s "${root_aged[$idx]}" ]] || continue
            while IFS= read -r -d '' f; do
                # Only regular files found under the expected roots are removed.
                if [[ -f "$f" && ! -L "$f" ]] && rm -- "$f" 2>/dev/null; then
                    deleted=$((deleted + 1))
                fi
            done < "${root_aged[$idx]}"
        done
        # The reference root is enumerated read-only and never deleted.
    fi

    sup_log RECLAIM_SUMMARY "retentionDays=$retention_cut" "apply=$APPLY" "whatIf=$WHAT_IF" \
        "dryRun=$reclaim_dry" "totalReclaimableBytes=$total_reclaimable" "deleted=$deleted"

    for idx in 0 1 2; do
        if (( idx > 0 )); then sep=","; else sep=""; fi
        inv_roots_json+="$sep${root_json[$idx]}"
    done
    printf '{"roots":[%s],"totalReclaimableBytes":%s,"deleted":%s,"dryRun":%s}\n' \
        "$inv_roots_json" "$total_reclaimable" "$deleted" "$(json_bool "$reclaim_dry")"

    if [[ "$DRY_RUN" != true ]] && (( ORPHANS_REMAINING > 0 )); then
        exit 2
    fi
    exit 0
}

on_unexpected() {
    local rc=$?
    sup_log CLEANUP_ERROR "error=unexpected-failure-line-$1-status-$rc" >/dev/null 2>&1 || true
    exit 1
}
trap 'on_unexpected $LINENO' ERR

main
