#!/usr/bin/env bash
# scripts/probe-agent-tools.sh
# Measures whether an OpenCode agent session can actually call a set of tools.
# Linux/Ubuntu port of scripts/probe-agent-tools.ps1.
#
# Runs `opencode run --agent <agent> --auto --format json <prompt>` and parses the raw JSON event
# stream. A tool counts as ok only when a tool part for it exists, its state status is `completed`,
# and its state carries no error. Exit 0 means every requested tool is ok; exit 1 means at least one
# is not ok (or the run timed out).
#
# SAFETY: the default path launches NOTHING. A real agent session (LLM calls, quota) starts
#         only with the explicit --run flag. Without --run the script prints the prompt and the
#         opencode command it would use and exits 0.
#
#
# Usage:
#   scripts/probe-agent-tools.sh --agent <name> --tools <a,b,...> [options]
#
# Options:
#   --agent <name>            Agent passed to `opencode run --agent` (required).
#   --tools <a,b,...>         Comma-separated tool names to probe. Repeatable (required).
#   --spawn-grandchild        Probe depth 2 instead of the direct child session.
#   --out <file>              Result JSON. Existing classes are kept; the same class name is replaced.
#                             Default: .opencode/state/agent-capability-audit-2026-11/runtime-probe.json
#   --runtime-dir <dir>       Directory for raw transcripts and stderr captures.
#                             Default: .opencode/state/agent-capability-audit-2026-11/runtime
#   --class <name>            Class label written to the result JSON (child | grandchild). Default: child.
#   --run-timeout-sec <n>     Per-run wall clock limit; a run that exceeds it is killed and marked
#                             timed_out. Default: 900.
#   --no-exa                  Sets OPENCODE_ENABLE_EXA to an empty value for the child process only.
#   --cwd <dir>               Working directory for the opencode process. Default: current directory.
#   --expect-unavailable      Invert the verdict: exit 0 when every requested tool is absent.
#   --run                     Launch the real agent session (LLM calls). Without it: preview only.
#   --dry-run                 Same as omitting --run: print the prompt and command; launch nothing.
#   -h, --help                Show this help.
set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="probe-agent-tools"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

US=$'\x1f'
STATE_DIR_DEFAULT=".opencode/state/agent-capability-audit-2026-11"

# Regexes (ERE for bash =~), kept in variables so no shell quoting is needed.
RE_TOOLPART='"part":[{]"type":"tool","tool":"([^"]+)"'
RE_STATUS='"status":"([a-zA-Z]+)"'
RE_ERRSTR='"error":"((\\.|[^"\\])*)"'
RE_ERROBJ='"error":[[:space:]]*[{]'
RE_OUTSTR='"output":"((\\.|[^"\\])*)"'
RE_TEXT='"text":"((\\.|[^"\\])*)"'
RE_UTAIL='\\u[0-9a-fA-F]{0,3}$'
RE_FABLE='fable-method'

usage() {
    cat <<'EOF'
Usage: scripts/probe-agent-tools.sh --agent <name> --tools <a,b,...> [options]

Measures whether an OpenCode agent session can actually call a set of tools.
The default path launches nothing. A real agent session (LLM calls, quota) starts
only when --run is given. Without --run the prompt and command are printed and the
script exits 0.
Use --dry-run for the same preview explicitly.

Options:
  --agent <name>            Agent passed to `opencode run --agent` (required).
  --tools <a,b,...>         Comma-separated tool names to probe. Repeatable (required).
  --spawn-grandchild        Probe depth 2 instead of the direct child session.
  --out <file>              Result JSON; existing classes are kept, the same class name is replaced.
                            Default: .opencode/state/agent-capability-audit-2026-11/runtime-probe.json
  --runtime-dir <dir>       Raw transcript and stderr directory.
                            Default: .opencode/state/agent-capability-audit-2026-11/runtime
  --class <name>            Class label (child | grandchild). Default: child.
  --run-timeout-sec <n>     Per-run wall clock limit in seconds. Default: 900.
  --no-exa                  Sets OPENCODE_ENABLE_EXA to empty for the opencode process only.
  --cwd <dir>               Working directory for opencode. Default: current directory.
  --expect-unavailable      Invert the verdict: exit 0 when every requested tool is absent.
  --run                     Launch the real agent session (LLM calls).
  --dry-run                 Preview only (same as omitting --run); launch nothing, write nothing.
  -h, --help                Show this help.

Exit codes: 0 verdict pass, 1 verdict fail (or timed out), other errors exit 1 with a message.
EOF
}

# ---------------------------------------------------------------- arguments

AGENT=""
TOOLS_RAW=()
SPAWN=false
OUT="$STATE_DIR_DEFAULT/runtime-probe.json"
RUNTIME_DIR="$STATE_DIR_DEFAULT/runtime"
CLASS=child
RUN_TIMEOUT=900
NOEXA=false
CWD=""
EXPECT_UNAVAIL=false
DRY_RUN=false
RUN_MODE=false

while (( $# > 0 )); do
    case "$1" in
        --agent) AGENT="${2:-}"; shift 2 ;;
        --tools) TOOLS_RAW+=("${2:-}"); shift 2 ;;
        --spawn-grandchild) SPAWN=true; shift ;;
        --out) OUT="${2:-}"; shift 2 ;;
        --runtime-dir) RUNTIME_DIR="${2:-}"; shift 2 ;;
        --class) CLASS="${2:-}"; shift 2 ;;
        --run-timeout-sec) RUN_TIMEOUT="${2:-}"; shift 2 ;;
        --no-exa) NOEXA=true; shift ;;
        --cwd) CWD="${2:-}"; shift 2 ;;
        --expect-unavailable) EXPECT_UNAVAIL=true; shift ;;
        --run) RUN_MODE=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done

if [[ -z "$AGENT" && ${#TOOLS_RAW[@]} -eq 0 ]]; then
    log_info "no --agent/--tools given; nothing to probe (no LLM call). Pass --agent <name> --tools <a,b> --run for a real probe."
    exit 0
fi
[[ -n "$AGENT" ]] || die "--agent <name> is required (see --help)"
(( ${#TOOLS_RAW[@]} > 0 )) || die "--tools <a,b,...> is required (see --help)"
[[ "$RUN_TIMEOUT" =~ ^[0-9]+$ ]] || die "--run-timeout-sec must be a whole number of seconds"

# Split comma-separated tool lists, trim pieces, drop empties.
TOOLS=()
for raw in "${TOOLS_RAW[@]}"; do
    IFS=',' read -r -a pieces <<< "$raw"
    for piece in "${pieces[@]}"; do
        piece="${piece#"${piece%%[![:space:]]*}"}"
        piece="${piece%"${piece##*[![:space:]]}"}"
        if [[ -n "$piece" ]]; then TOOLS+=("$piece"); fi
    done
done
if (( ${#TOOLS[@]} == 0 )); then die "No tools requested."; fi

require_cmd jq "install with: sudo apt install jq"

ROOT_CWD="$(pwd)"
if [[ -n "$CWD" ]]; then
    ROOT_CWD="$(cd "$CWD" && pwd)" || die "cwd not found: $CWD"
fi

# ---------------------------------------------------------------- prompts

# probe_prompt <tool names...> -> REPLY
probe_prompt() {
    local s name hint
    s='Capability probe. Perform exactly the tool calls below, one time each, and nothing else. '
    s+='If a tool does not exist in your tool list, do not invent it and do not call a substitute. '
    s+='Do not create child runs unless vs_plan is one of the requested tools. Do not write files. '
    s+='Then output one line per requested tool in this exact form: '
    s+='TOOL=name STATE=ok-or-error-or-unavailable EXCERPT=first 100 characters of the tool result. '
    s+='Never call vs_start, vs_wait or vs_control. If vs_plan is requested, validate the plan and stop. '
    s+='Requested tools: '
    for name in "$@"; do
        hint='call it once with a minimal harmless input'
        case "$name" in
            read) hint='call read with filePath AGENTS.md and limit 1' ;;
            grep) hint='call grep with pattern verifier and path docs' ;;
            glob) hint='call glob with pattern README.md' ;;
            bash) hint='call bash with command echo probe and timeout 10000' ;;
            webfetch) hint='call webfetch with url https://example.com' ;;
            websearch) hint='call websearch with query opencode agent tools' ;;
            markmap_list_mindmaps) hint='call markmap_list_mindmaps with limit 1' ;;
            vs_view) hint='call vs_view with mode runs' ;;
            vs_plan) hint='call vs_plan with a plan that has objective probe and 2 independent tasks' ;;
        esac
        s+="[$name: $hint] "
    done
    REPLY="$s"
}

# tool_group <name> -> REPLY (file bash web mcp session delegate other)
tool_group() {
    local n="${1,,}"
    case "$n" in
        read|grep|glob) REPLY='file' ;;
        bash) REPLY='bash' ;;
        webfetch|websearch) REPLY='web' ;;
        vs_plan|vs_start|task|call_omo_agent) REPLY='delegate' ;;
        markmap_*|graphify_*|playwright_*|chrome-devtools_*) REPLY='mcp' ;;
        vs_view*|vs_wait*|vs_control*|session_*) REPLY='session' ;;
        *) REPLY='other' ;;
    esac
}

# ---------------------------------------------------------------- transcript parsing

# decode_json_str <raw escaped text> -> REPLY (ConvertFrom-JsonEscaped equivalent)
decode_json_str() {
    local raw="$1" out
    if (( ${#raw} > 1200 )); then raw="${raw:0:1200}"; fi
    while [[ "$raw" == *\\ ]]; do raw="${raw%\\}"; done
    if [[ "$raw" =~ $RE_UTAIL ]]; then raw="${raw:0:${#raw}-${#BASH_REMATCH[0]}}"; fi
    if out="$(printf '"%s"' "$raw" | jq -Rr 'fromjson' 2>/dev/null)"; then
        REPLY="$out"
    else
        REPLY="$raw"
    fi
}

# state_slice <line> -> SLICE (the balanced {...} after "state":, or empty)
state_slice() {
    local LC_ALL=C
    local line="$1" pre rest c i n depth=0
    SLICE=""
    if [[ "$line" != *'"state":{'* ]]; then return 0; fi
    pre="${line%%'"state":{'*}"
    rest="${line:${#pre}+8}"
    n=${#rest}
    for ((i=0;i<n;i++)); do
        c="${rest:i:1}"
        if [[ "$c" == '{' ]]; then
            depth=$((depth+1))
        elif [[ "$c" == '}' ]]; then
            depth=$((depth-1))
            if (( depth == 0 )); then SLICE="${rest:0:i+1}"; return 0; fi
        fi
    done
    SLICE="$rest"
}

# parse_transcript <file> -> P_NAME/P_STATUS/P_ERR/P_EXC (one entry per tool part), TEXTS
parse_transcript() {
    P_NAME=(); P_STATUS=(); P_ERR=(); P_EXC=(); TEXTS=()
    [[ -f "$1" ]] || return 0
    local line name status err exc
    while IFS= read -r line || [[ -n "$line" ]]; do
        if [[ "$line" == *'"type":"tool_use"'* ]]; then
            if [[ "$line" =~ $RE_TOOLPART ]]; then
                name="${BASH_REMATCH[1]}"
                status=""; err=""; exc=""
                state_slice "$line"
                if [[ -n "$SLICE" ]]; then
                    if [[ "$SLICE" =~ $RE_STATUS ]]; then status="${BASH_REMATCH[1]}"; fi
                    if [[ "$SLICE" =~ $RE_ERRSTR ]]; then
                        decode_json_str "${BASH_REMATCH[1]}"; err="$REPLY"
                    elif [[ "$SLICE" =~ $RE_ERROBJ ]]; then
                        err="error object present"
                    fi
                    if [[ "$SLICE" =~ $RE_OUTSTR ]]; then
                        decode_json_str "${BASH_REMATCH[1]}"; exc="$REPLY"
                    fi
                fi
                P_NAME+=("$name"); P_STATUS+=("$status"); P_ERR+=("$err"); P_EXC+=("$exc")
            fi
        elif [[ "$line" == *'"type":"text"'* ]]; then
            if [[ "$line" =~ $RE_TEXT ]]; then
                decode_json_str "${BASH_REMATCH[1]}"
                TEXTS+=("$REPLY")
            fi
        fi
    done < "$1"
}

# relay_lines <tool names...> -> RL_NAME/RL_STATE/RL_EXC from TEXTS (first TOOL= line per name)
relay_lines() {
    RL_NAME=(); RL_STATE=(); RL_EXC=()
    local t name esc re st ex
    for name in "$@"; do
        esc="$(printf '%s' "$name" | sed 's/[][\\.*^$+?(){}|/]/\\&/g')"
        re="TOOL=${esc}[[:space:]]+STATE=([A-Za-z]+)([[:space:]]+EXCERPT=(.*))?"
        for t in "${TEXTS[@]}"; do
            if [[ "$t" =~ $re ]]; then
                st="${BASH_REMATCH[1]}"
                ex="${BASH_REMATCH[3]:-}"
                ex="${ex%%$'\n'*}"
                if (( ${#ex} > 140 )); then ex="${ex:0:140}"; fi
                RL_NAME+=("$name"); RL_STATE+=("$st"); RL_EXC+=("$ex")
                break
            fi
        done
    done
}

# first_excerpt_of <name> -> REPLY (first non-empty excerpt of that name's parts, normalized, 100 chars)
first_excerpt_of() {
    local name="$1" i raw one
    REPLY=""
    for ((i=0;i<${#P_NAME[@]};i++)); do
        if [[ "${P_NAME[i]}" == "$name" && -n "${P_EXC[i]}" ]]; then
            raw="${P_EXC[i]}"
            one="$(printf '%s' "$raw" | tr -s '[:space:]' ' ' | sed 's/^ //; s/ $//')"
            if (( ${#one} > 100 )); then one="${one:0:100}"; fi
            REPLY="$one"
            return 0
        fi
    done
}

# ---------------------------------------------------------------- cells

# Global per-cell result, built by build_cells.
CELLS_JSON="[]"

# build_cells <depth> <run hint> -> CELLS_JSON (one cell per tool group present, mirrors New-Cells)
build_cells() {
    local depth="$1" hint="$2" g n i ri names_in cells_list="" first_err
    local -a called_list=()
    local avail_flag allok used_parts used_relay excerpt name
    local parts_n name_ok name_err name_exc cell evidence called_n
    local -a groups_order=(file bash web mcp session delegate other)
    local -a group_of=() name_list=()
    for name in "${TOOLS[@]}"; do
        tool_group "$name"; group_of+=("$REPLY"); name_list+=("$name")
    done
    for g in "${groups_order[@]}"; do
        names_in=()
        for ((i=0;i<${#name_list[@]};i++)); do
            if [[ "${group_of[i]}" == "$g" ]]; then names_in+=("${name_list[i]}"); fi
        done
        (( ${#names_in[@]} > 0 )) || continue

        called_list=(); avail_flag=false; allok=true; first_err=""; excerpt=""
        used_parts=false; used_relay=false
        for name in "${names_in[@]}"; do
            parts_n=0
            for ((i=0;i<${#P_NAME[@]};i++)); do
                if [[ "${P_NAME[i]}" == "$name" ]]; then parts_n=$((parts_n+1)); fi
            done
            ri=-1
            for ((i=0;i<${#RL_NAME[@]};i++)); do
                if [[ "${RL_NAME[i]}" == "$name" ]]; then ri=$i; break; fi
            done
            if (( depth >= 2 && ri >= 0 )) || (( parts_n == 0 && ri >= 0 )); then
                used_relay=true
                if [[ "${RL_STATE[ri]}" == ok ]]; then
                    avail_flag=true; called_list+=("$name")
                else
                    allok=false
                    if [[ -z "$first_err" ]]; then first_err="$name: relay state ${RL_STATE[ri]}"; fi
                fi
                if [[ -z "$excerpt" && -n "${RL_EXC[ri]}" ]]; then excerpt="${RL_EXC[ri]}"; fi
            elif (( parts_n > 0 )); then
                used_parts=true
                called_list+=("$name"); avail_flag=true
                name_ok=true; name_err=""
                for ((i=0;i<${#P_NAME[@]};i++)); do
                    [[ "${P_NAME[i]}" == "$name" ]] || continue
                    if [[ -n "${P_ERR[i]}" ]]; then
                        name_ok=false
                        if [[ -z "$name_err" ]]; then name_err="$name: ${P_ERR[i]}"; fi
                    fi
                    if [[ -n "${P_STATUS[i]}" && "${P_STATUS[i]}" != completed ]]; then
                        name_ok=false
                        if [[ -z "$name_err" ]]; then name_err="$name: status ${P_STATUS[i]}"; fi
                    fi
                done
                if [[ "$name_ok" != true ]]; then allok=false; fi
                if [[ -z "$first_err" && -n "$name_err" ]]; then first_err="$name_err"; fi
                if [[ -z "$excerpt" ]]; then
                    first_excerpt_of "$name"; name_exc="$REPLY"
                    if [[ -n "$name_exc" ]]; then excerpt="$name_exc"; fi
                fi
            else
                allok=false
                local msg="$name: no tool part in transcript"
                if [[ -n "$hint" ]]; then msg+=" | run errors: $hint"; fi
                if [[ -z "$first_err" ]]; then first_err="$msg"; fi
            fi
        done

        if [[ -n "$first_err" && "$g" == bash ]] && [[ "$first_err" =~ $RE_FABLE ]]; then
            first_err+=" | probe_mode:root_session_guard"
        fi

        if [[ "$used_parts" == true && "$used_relay" == true ]]; then evidence='mixed_child_transcript_and_relay'
        elif [[ "$used_parts" == true ]]; then evidence='child_transcript'
        elif [[ "$used_relay" == true ]]; then evidence='relayed_report'
        else evidence='none'
        fi

        called_n=${#called_list[@]}
        local called_bool=false ok_bool=false rn_bool=false
        if (( called_n > 0 )); then called_bool=true; fi
        if [[ "$avail_flag" == true && "$allok" == true ]]; then ok_bool=true; fi
        if [[ -n "$excerpt" ]]; then rn_bool=true; fi

        cell="$(printf '%s\n' "${names_in[@]}" | jq -Rsc \
            --arg group "$g" --argjson depth "$depth" \
            --argjson available "$avail_flag" --argjson called "$called_bool" \
            --argjson ok "$ok_bool" --argjson rn "$rn_bool" \
            --arg err "$first_err" --arg exc "$excerpt" --arg ev "$evidence" \
            --argjson called_tools "$(printf '%s\n' "${called_list[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')" \
            --argjson called_count "$called_n" --arg at "$(date -Iseconds)" '
            {group: $group,
             tools: (split("\n") | map(select(length > 0))),
             depth: $depth,
             available: $available,
             called: $called,
             called_tools: $called_tools,
             called_count: $called_count,
             ok: $ok,
             result_nonempty: $rn,
             error: (if $err == "" then null else $err end),
             result_excerpt: (if $exc == "" then null else $exc end),
             evidence: $ev,
             measured_at: $at}')"
        cells_list+="$cell"$'\n'
    done
    CELLS_JSON="$(printf '%s' "$cells_list" | jq -s '.')"
}

# ---------------------------------------------------------------- grandchild prompt

prompt_for_run() {
    local n=${#TOOLS[@]} half p1 p2 s
    if [[ "$SPAWN" != true ]]; then
        probe_prompt "${TOOLS[@]}"
        PROMPT="$REPLY"
        return 0
    fi
    half=$(( (n + 1) / 2 ))
    local -a first=("${TOOLS[@]:0:half}") second=()
    if (( n > half )); then second=("${TOOLS[@]:half}"); fi
    if (( ${#second[@]} == 0 )); then second=("${TOOLS[0]}"); fi
    probe_prompt "${first[@]}"; p1="$REPLY"
    probe_prompt "${second[@]}"; p2="$REPLY"
    s='Depth 2 probe. Open a Run with the vs_plan tool, then vs_start, then vs_wait, then vs_view with mode report. '
    s+='The plan needs objective depth-2-probe, max_concurrent 2 and exactly 2 tasks that are independent: '
    s+="task id g1 with agent $AGENT and prompt: $p1 "
    s+="task id g2 with agent $AGENT and prompt: $p2 "
    s+='Each task done_when is: the task reports one TOOL= line per requested tool. '
    s+='After the report, output every TOOL= line reported by the grandchildren, one per line, unchanged. '
    s+='Call todowrite with the full task list before vs_start, otherwise vs_start is refused with todo_required_before_dispatch. '
    s+='Do not perform the tool calls yourself. Do not call other tools.'
    PROMPT="$s"
}

# ---------------------------------------------------------------- main

DEPTH=1
if [[ "$SPAWN" == true ]]; then DEPTH=2; fi

prompt_for_run
STAMP="$(date +%Y%m%d-%H%M%S)-$$-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')"
TAG="$CLASS-$STAMP"
RUN_OUT="$RUNTIME_DIR/probe-$TAG.json"
RUN_ERR="$RUNTIME_DIR/probe-$TAG.err.txt"
RUN_IN="$RUNTIME_DIR/probe-$TAG.stdin.txt"

if [[ "$RUN_MODE" != true || "$DRY_RUN" == true ]]; then
    if [[ "$RUN_MODE" != true ]]; then
        log_info "preview only: no --run given, so nothing is launched and no LLM is called"
    else
        log_info "dry-run: nothing is launched and no file is written"
    fi
    printf 'agent=%s class=%s depth=%s cwd=%s run_timeout_sec=%s no_exa=%s\n' \
        "$AGENT" "$CLASS" "$DEPTH" "$ROOT_CWD" "$RUN_TIMEOUT" "$NOEXA"
    printf 'would run: (cd %q && [OPENCODE_ENABLE_EXA=] timeout -k 10 %s opencode run --agent %q --auto --format json <prompt>) </dev/null >%q 2>%q\n' \
        "$ROOT_CWD" "$RUN_TIMEOUT" "$AGENT" "$RUN_OUT" "$RUN_ERR"
    printf 'prompt: %s\n' "$PROMPT"
    exit 0
fi

require_cmd opencode "install the OpenCode CLI first (not found on PATH)"
require_cmd timeout "install coreutils"

mkdir -p "$RUNTIME_DIR"
: > "$RUN_IN"
RUN_RC=0
(
    if [[ "$NOEXA" == true ]]; then export OPENCODE_ENABLE_EXA=; fi
    cd "$ROOT_CWD"
    exec timeout -k 10 "$RUN_TIMEOUT" opencode run --agent "$AGENT" --auto --format json "$PROMPT"
) < "$RUN_IN" > "$RUN_OUT" 2> "$RUN_ERR" || RUN_RC=$?
TIMED_OUT=false
if [[ "$RUN_RC" == 124 || "$RUN_RC" == 137 ]]; then TIMED_OUT=true; fi

parse_transcript "$RUN_OUT"

if [[ "$SPAWN" == true ]]; then
    relay_lines "${TOOLS[@]}"
else
    RL_NAME=(); RL_STATE=(); RL_EXC=()
fi

# Run-level error hint: unique "name: error" messages (truncated 160) for tool parts that failed.
RUN_HINT=""
declare -a hint_msgs=()
for ((i=0;i<${#P_NAME[@]};i++)); do
    if [[ "${P_STATUS[i]}" == error || -n "${P_ERR[i]}" ]]; then
        msg="${P_NAME[i]}"
        if [[ -n "${P_ERR[i]}" ]]; then msg+=": ${P_ERR[i]}"; fi
        msg="${msg:0:160}"
        seen=false
        for m in "${hint_msgs[@]:-}"; do
            if [[ "$m" == "$msg" ]]; then seen=true; break; fi
        done
        if [[ "$seen" != true ]]; then hint_msgs+=("$msg"); fi
    fi
done
if (( ${#hint_msgs[@]} > 0 )); then
    join_by_hint=""
    for m in "${hint_msgs[@]}"; do join_by_hint+="${join_by_hint:+ ; }$m"; done
    RUN_HINT="$join_by_hint"
fi

build_cells "$DEPTH" "$RUN_HINT"

AGENT_SOURCE=unknown
if [[ -f "$ROOT_CWD/.opencode/agents/$AGENT.md" ]]; then
    AGENT_SOURCE=project
elif [[ -f "$(opencode_config_dir)/agents/$AGENT.md" ]]; then
    AGENT_SOURCE=global
fi

ENV_NOTE=null
if [[ "$NOEXA" == true ]]; then
    ENV_NOTE='"OPENCODE_ENABLE_EXA set to empty for the child process only; parent env restored after the run"'
fi

ANY_CALLED="$(jq '[.[] | select(.called)] | length > 0' <<< "$CELLS_JSON")"
ANY_NONEMPTY="$(jq '[.[] | select(.result_nonempty)] | length > 0' <<< "$CELLS_JSON")"
NOW="$(date -Iseconds)"
REQUESTED_JSON="$(printf '%s\n' "${TOOLS[@]}" | jq -Rsc 'split("\n") | map(select(length > 0))')"

ENTRY="$(jq -nc \
    --arg class "$CLASS" --arg agent "$AGENT" --arg agent_source "$AGENT_SOURCE" \
    --arg cwd "$ROOT_CWD" --argjson depth "$DEPTH" \
    --argjson called "$ANY_CALLED" --argjson result_nonempty "$ANY_NONEMPTY" \
    --argjson run_exit "$RUN_RC" --argjson timed_out "$TIMED_OUT" \
    --arg transcript "$RUN_OUT" --argjson requested "$REQUESTED_JSON" \
    --argjson env_note "$ENV_NOTE" --argjson cells "$CELLS_JSON" --arg at "$NOW" '
    {class: $class, agent: $agent, agent_source: $agent_source, cwd: $cwd, depth: $depth,
     called: $called, result_nonempty: $result_nonempty, run_exit: $run_exit, timed_out: $timed_out,
     transcript: $transcript, requested: $requested, env_note: $env_note, cells: $cells, measured_at: $at}')"

# Merge into the result file: keep other classes, replace the one with the same class name.
mkdir -p "$(dirname "$OUT")"
if [[ -f "$OUT" ]] && jq -e . "$OUT" >/dev/null 2>&1; then
    BASE="$(cat "$OUT")"
else
    BASE="$(jq -nc --arg agent "$AGENT" --arg at "$NOW" \
        '{schema_version: 1, agent: $agent, generated_at: $at, classes: []}')"
fi
jq --arg cls "$CLASS" --arg at "$NOW" --argjson entry "$ENTRY" '
    .generated_at = $at
    | .classes = ([(.classes // [])[] | select(.class != $cls)] + [$entry])' <<< "$BASE" > "$OUT.tmp"
mv "$OUT.tmp" "$OUT"

# Per-cell summary, same layout as the PowerShell output.
bool_word() { if [[ "$1" == true ]]; then REPLY=True; else REPLY=False; fi; }
while IFS="$US" read -r g dp av ok called cc tl er; do
    printf '%-9s depth=%s available=%-5s ok=%-5s called=%s(%s) tools=[%s] error=%s\n' \
        "$g" "$dp" "$av" "$ok" "$called" "$cc" "$tl" "$er"
done < <(jq -r '.[] | [.group, (.depth | tostring),
    (if .available then "True" else "False" end),
    (if .ok then "True" else "False" end),
    (if .called then "True" else "False" end),
    (.called_count | tostring),
    (.called_tools | join(",")),
    (.error // "")] | join("\u001f")' <<< "$CELLS_JSON")

bool_word "$TIMED_OUT"; TO_WORD="$REPLY"
printf 'cwd=%s agent_source=%s\n' "$ROOT_CWD" "$AGENT_SOURCE"
printf 'exit_code=%s timed_out=%s transcript=%s\n' "$RUN_RC" "$TO_WORD" "$RUN_OUT"

FAILED_COUNT="$(jq '[.[] | select(.ok | not)] | length' <<< "$CELLS_JSON")"
ANY_AVAILABLE="$(jq '[.[] | select(.available)] | length > 0' <<< "$CELLS_JSON")"

if [[ "$EXPECT_UNAVAIL" == true ]]; then
    printf 'expect_unavailable=true any_available=%s\n' "$ANY_AVAILABLE"
    if [[ "$ANY_AVAILABLE" == false && "$TIMED_OUT" != true ]]; then exit 0; fi
    exit 1
fi

if (( FAILED_COUNT == 0 )) && [[ "$TIMED_OUT" != true ]]; then exit 0; fi
exit 1
