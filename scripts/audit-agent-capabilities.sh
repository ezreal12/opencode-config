#!/usr/bin/env bash
# scripts/audit-agent-capabilities.sh
# Read-only audit of every place this config repo restricts a sub-agent, tool or surface.
# Linux/Ubuntu port of scripts/audit-agent-capabilities.ps1.
#
# Usage:
#   scripts/audit-agent-capabilities.sh --check <name> [--root <dir>] [--emit] [--allow-live-probe]
#   scripts/audit-agent-capabilities.sh -h | --help
#
# Check names:
#   Surfaces Inventory Agents PermissionKeys Mcp EnvGates Hooks PromptHints
#   ProbeMatrix Delta Fixes Residual Frozen Scope SelfTest Repro
#   Sync Floor Tests ProbeStability CrossProject
#
# Output: one line per probe: "PASS <id>" or "FAIL <id> <reason>".
# Exit code: 0 when every probe passes, 1 when any probe fails,
#            2 when the check was skipped and nothing failed (ProbeStability without --allow-live-probe).
#
# --root <dir>        Overrides the repo root (SelfTest uses it to build a throw-away fixture).
# --emit              Bootstrap only: write INVENTORY.jsonl (Inventory) or frozen-baseline.json (Frozen)
#                     instead of comparing. Never used by verification runs.
# --allow-live-probe  Required for ProbeStability. It launches 3 real opencode agent runs (LLM calls, quota).
#
# Inventory effect vocabulary (see RESTRICTION-SURFACES.md):
#   deny | ask | allowlist-absent | env-gate | prompt-hint | depth
#
# Sort order: INVENTORY rows are sorted bytewise (LC_ALL=C). The PowerShell original used culture-aware
# sorting, so an INVENTORY.jsonl generated on Windows is not byte-identical to one generated here.
set -euo pipefail

# shellcheck disable=SC2034  # read by lib/common.sh log helpers
SCRIPT_TAG="audit-agent-capabilities"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"
SCRIPT_PATH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/$(basename "${BASH_SOURCE[0]}")"

# ---------------------------------------------------------------- constants

US=$'\x1f'
STATE_REL=".opencode/state/agent-capability-audit-2026-11"
GDIR="$(opencode_config_dir)"
CHECK_NAMES="Surfaces Inventory Agents PermissionKeys Mcp EnvGates Hooks PromptHints ProbeMatrix Delta Fixes Residual Frozen Scope SelfTest Repro Sync Floor Tests ProbeStability CrossProject"

READONLY_AGENTS=(
    .opencode/agents/Verifier-Sisyphus.md
    .opencode/agents/Verifier-Team-Lead.md
    .opencode/agents/Verifier-Team-Member.md
    .opencode/agents/verifier.md
)

FROZEN_FILES=(
    .opencode/agents/Verifier-Sisyphus.md
    .opencode/agents/Verifier-Team-Lead.md
    .opencode/agents/Verifier-Team-Member.md
    .opencode/agents/verifier.md
    .opencode/plugins/verifier-engine.js
    .opencode/plugins/verifier-engine/core.mjs
    .opencode/plugins/verifier-loop-controller.js
)

VERIFICATION_AGENTS=(Verifier-Sisyphus Verifier-Team-Lead Verifier-Team-Member verifier)

ALLOWED_ARTIFACTS=(
    "$STATE_REL/AGENT-COVERAGE.md"
    "$STATE_REL/INVENTORY.jsonl"
    "$STATE_REL/RESTRICTION-SURFACES.md"
    "$STATE_REL/frozen-baseline.json"
    "$STATE_REL/DELTA.md"
    "$STATE_REL/FIXES.md"
    "$STATE_REL/PROOF.md"
    "$STATE_REL/RESIDUAL.md"
    "$STATE_REL/SCOPE.md"
    "$STATE_REL/verify-01.md"
    "$STATE_REL/verify-02.md"
    "$STATE_REL/verify-03.md"
    "$STATE_REL/verify-04.md"
    "$STATE_REL/verify-05.md"
    "$STATE_REL/verify-06.md"
    "$STATE_REL/verify-07.md"
    "$STATE_REL/agent-tools.json"
    "$STATE_REL/cross-project-control.json"
    "$STATE_REL/cross-project-post.json"
    scripts/audit-agent-capabilities.sh
)

EFFECT_ENUM=(deny ask allowlist-absent env-gate prompt-hint depth)

# Required hint phrases: these describe a missing tool or a substitute for one.
HINT_PHRASES=('도구가 없다' 'not available' 'use curl' 'exa/websearch' '도구가 없으면')
HINT_WL_RE='(^|/)(test|e2e)(/|$)|\.test\.'
HINT_WL_REASON='test/e2e fixture: states the ban, not an agent-facing hint'

# Regexes (ERE for bash =~). Kept in variables so that | and ( ) need no shell quoting.
RE_TOOLS_HDR='^tools:[[:space:]]*$'
RE_TOOL_LINE='^[[:space:]]+"?([A-Za-z0-9_.*-]+)"?[[:space:]]*:[[:space:]]*(true|false)[[:space:]]*$'
RE_PERM_HDR='^permission:[[:space:]]*$'
RE_PK_SCALAR='^[[:space:]]{2}"?([A-Za-z0-9_.*-]+)"?[[:space:]]*:[[:space:]]*"?(allow|deny|ask)"?[[:space:]]*$'
RE_PK_MAP='^[[:space:]]{2}"?([A-Za-z0-9_.*-]+)"?[[:space:]]*:[[:space:]]*$'
RE_PK_SUB='^[[:space:]]{4,}"?([^":]+)"?[[:space:]]*:[[:space:]]*"?(allow|deny|ask)"?[[:space:]]*$'
RE_TOP_KEY='^[^[:space:]]'
RE_CFG_PERM='^[[:space:]]*"permission"[[:space:]]*:[[:space:]]*\{[[:space:]]*$'
RE_CFG_CONT='"([A-Za-z0-9_*]+)"[[:space:]]*:[[:space:]]*\{'
RE_CFG_CLOSE='^[[:space:]]*\},?[[:space:]]*$'
RE_CFG_SUB='"([^"]+)"[[:space:]]*:[[:space:]]*"(allow|deny|ask)"'
RE_OMO_DIS='"disabled_agents"[[:space:]]*:[[:space:]]*\['
RE_QUOTED_ITEM='^[[:space:]]*"([A-Za-z0-9_.-]+)"[[:space:]]*,?[[:space:]]*$'
RE_ALLOWED_TOOLS='^allowed-tools[[:space:]]*:[[:space:]]*(.+)$'
RE_HOOK='^[[:space:]]*"?(tool\.execute\.(before|after)|permission\.ask|chat\.params|chat\.message|shell\.env|event)"?[[:space:]]*:'
RE_L7='read-only|never[[:space:]]+(writes|creates|edits)|write[[:space:]]+forbidden'
RE_MCP_HDR='^[[:space:]]*"mcp"[[:space:]]*:[[:space:]]*\{'
RE_MCP_SRV='^"([A-Za-z0-9_.-]+)"[[:space:]]*:[[:space:]]*\{'
RE_SURF_ROW='^[|][[:space:]]*(L[0-9]+)[[:space:]]*[|]'
RE_SURF_REF='[A-Za-z0-9_./-]+[.](md|jsonc|json|js|mjs|ps1):[0-9]+'
RE_OMO_SEC='^[[:space:]]{4}"(agents|categories|disabled_agents)"[[:space:]]*:[[:space:]]*[{[]'
RE_OMO_CLOSE='^[[:space:]]{4}[]}]'
RE_OMO_DIS_ITEM='^[[:space:]]*"([A-Za-z0-9_.-]+)"'
RE_OMO_MAP_ITEM='^[[:space:]]{6}"([A-Za-z0-9_.-]+)"[[:space:]]*:[[:space:]]*[{]'
RE_LAYER='^L(1[0-2]|[1-9])$'
RE_DELTA_SEP='^[[:space:]]*[|][[:space:]]*[-:]+'
RE_DELTA_HDR='[|][[:space:]]*(id|layer|item|status)[[:space:]]*[|]'
RE_DELTA_BUL='^[[:space:]]*[-*][[:space:]]+[^[:space:]]'
RE_MARK='RESOLVED|PENDING|OPEN|WONTFIX'
RE_TESTPATH='/(test|e2e|[.]test)/'

# ---------------------------------------------------------------- usage

usage() {
    cat <<'EOF'
Usage: scripts/audit-agent-capabilities.sh --check <name> [--root <dir>] [--emit] [--allow-live-probe]

Read-only audit of every place this config repo restricts a sub-agent, tool or surface.
Prints "PASS <id>" or "FAIL <id> <reason>" for each probe.

Check names:
  Surfaces Inventory Agents PermissionKeys Mcp EnvGates Hooks PromptHints
  ProbeMatrix Delta Fixes Residual Frozen Scope SelfTest Repro
  Sync Floor Tests ProbeStability CrossProject

Options:
  --check <name>        Check to run (required).
  --root <dir>          Repo root (default: the repo containing this script).
  --emit                Bootstrap: write INVENTORY.jsonl (--check Inventory) or frozen-baseline.json
                        (--check Frozen) instead of comparing. Other checks ignore it.
  --allow-live-probe    Required for --check ProbeStability. That check launches 3 real opencode
                        agent runs (LLM calls, consumes quota). Without it the check prints SKIP.
  -h, --help            Show this help.

Exit codes: 0 all pass, 1 any FAIL, 2 skipped (nothing failed, nothing verified).
EOF
}

# ---------------------------------------------------------------- arguments

CHECK=""
ROOT=""
EMIT=false
ALLOW_LIVE=false
FAILED=0
SKIPPED=0

while (( $# > 0 )); do
    case "$1" in
        --check) CHECK="${2:-}"; shift 2 ;;
        --check=*) CHECK="${1#--check=}"; shift ;;
        --root) ROOT="${2:-}"; shift 2 ;;
        --root=*) ROOT="${1#--root=}"; shift ;;
        --emit) EMIT=true; shift ;;
        --allow-live-probe) ALLOW_LIVE=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done

[[ -n "$CHECK" ]] || die "--check <name> is required (see --help)"
case " $CHECK_NAMES " in
    *" $CHECK "*) ;;
    *) die "unknown check: $CHECK (valid: $CHECK_NAMES)" ;;
esac

if [[ -z "$ROOT" ]]; then ROOT="$REPO_ROOT"; fi
ROOT="$(cd "$ROOT" && pwd)" || die "root directory not found: $ROOT"

require_cmd jq "install with: sudo apt install jq"
require_cmd sha256sum
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
ROWS_FILE=""

# ---------------------------------------------------------------- helpers

# res <id> <true|false> [reason] -- prints one result line and records failures.
res() {
    if [[ "$2" == true ]]; then
        printf 'PASS %s\n' "$1"
    else
        FAILED=1
        printf 'FAIL %s %s\n' "$1" "${3:-failed}"
    fi
}

# join_by <sep> <items...> -- joins into REPLY (multi-character separators supported).
join_by() {
    local sep="$1" out="" first=1 x
    shift
    for x in "$@"; do
        if (( first )); then out="$x"; first=0; else out+="$sep$x"; fi
    done
    REPLY="$out"
}

in_list() {  # in_list <needle> <items...>
    local needle="$1" x
    shift
    for x in "$@"; do
        if [[ "$x" == "$needle" ]]; then return 0; fi
    done
    return 1
}

trim() {  # trim <text> -> REPLY
    REPLY="$1"
    REPLY="${REPLY#"${REPLY%%[![:space:]]*}"}"
    REPLY="${REPLY%"${REPLY##*[![:space:]]}"}"
}

san() {  # san <text> -> REPLY, row-field sanitizer (tabs/LF -> space, CR removed)
    local s="$1"
    s="${s//$'\t'/ }"
    s="${s//$'\r'/}"
    s="${s//$'\n'/ }"
    REPLY="$s"
}

# load_lines <file> -> LINES (CR before LF removed, final partial line kept; missing file = empty)
load_lines() {
    LINES=()
    [[ -f "$1" ]] || return 0
    local l
    while IFS= read -r l || [[ -n "$l" ]]; do
        LINES+=("${l%$'\r'}")
    done < "$1"
}

rel_of() {  # rel_of <absolute path under ROOT> -> REPLY (forward slashes)
    local r="${1#"$ROOT"}"
    REPLY="${r#/}"
}

norm_hash() {  # norm_hash <file> -> REPLY = uppercase SHA256 with CR-before-LF removed
    local h
    h="$(sed 's/\r$//' "$1" | sha256sum)"
    h="${h%% *}"
    REPLY="${h^^}"
}

raw_hash() {  # raw_hash <file> -> REPLY = uppercase SHA256 of the raw bytes
    local h
    h="$(sha256sum "$1")"
    h="${h%% *}"
    REPLY="${h^^}"
}

find_sorted() {  # find_sorted <dir> <find args...>; prints sorted paths, nothing if dir missing
    local d="$1"
    shift
    [[ -d "$d" ]] || return 0
    find "$d" "$@" | LC_ALL=C sort
}

agent_files() {  # agent definition files in .opencode/agents (README.md excluded), sorted
    local f
    for f in "$ROOT"/.opencode/agents/*.md; do
        if [[ -f "$f" && "${f##*/}" != README.md ]]; then printf '%s\n' "$f"; fi
    done | LC_ALL=C sort
}

# load_agent_doc <file> -> LINES, FRONT_END (index of the closing '---', -1 when absent)
load_agent_doc() {
    load_lines "$1"
    FRONT_END=-1
    if (( ${#LINES[@]} > 0 )); then
        trim "${LINES[0]}"
        if [[ "$REPLY" == --- ]]; then
            local i
            for ((i=1;i<${#LINES[@]};i++)); do
                trim "${LINES[i]}"
                if [[ "$REPLY" == --- ]]; then FRONT_END=$i; break; fi
            done
        fi
    fi
}

# agent_tools_map -> TK (names), TV (true|false), TL (1-based line) from the front matter tools block.
agent_tools_map() {
    TK=(); TV=(); TL=()
    (( FRONT_END >= 1 )) || return 0
    local inT=0 i l
    for ((i=1;i<FRONT_END;i++)); do
        l="${LINES[i]}"
        if [[ "$l" =~ $RE_TOOLS_HDR ]]; then inT=1; continue; fi
        if (( ! inT )); then continue; fi
        if [[ "$l" =~ $RE_TOP_KEY ]]; then break; fi
        if [[ "$l" =~ $RE_TOOL_LINE ]]; then
            TK+=("${BASH_REMATCH[1]}")
            TV+=("${BASH_REMATCH[2]}")
            TL+=("$((i+1))")
        fi
    done
}

# perm_parse -> records on stdout (fields separated by US), from LINES/FRONT_END:
#   K<US>key<US>value<US>line                                 scalar permission key
#   M<US>key<US>line<US>nsub<US>hasdeny<US>hasask<US>hasstar  map permission key (emitted when closed)
#   S<US>container<US>pattern<US>value<US>line               sub rule under a map key
perm_parse() {
    (( FRONT_END >= 1 )) || return 0
    local inperm=0 cont="" cline=0 nsub=0 hd=0 ha=0 hs=0 i l pat v
    for ((i=1;i<FRONT_END;i++)); do
        l="${LINES[i]}"
        if [[ "$l" =~ $RE_PERM_HDR ]]; then inperm=1; continue; fi
        if (( ! inperm )); then continue; fi
        if [[ "$l" =~ $RE_TOP_KEY ]]; then break; fi
        if [[ "$l" =~ $RE_PK_SCALAR ]]; then
            printf "K${US}%s${US}%s${US}%s\n" "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "$((i+1))"
            cont=""; nsub=0; hd=0; ha=0; hs=0
            continue
        fi
        if [[ "$l" =~ $RE_PK_MAP ]]; then
            if [[ -n "$cont" ]]; then
                printf "M${US}%s${US}%s${US}%s${US}%s${US}%s${US}%s\n" "$cont" "$cline" "$nsub" "$hd" "$ha" "$hs"
            fi
            cont="${BASH_REMATCH[1]}"; cline=$((i+1)); nsub=0; hd=0; ha=0; hs=0
            continue
        fi
        if [[ -n "$cont" ]] && [[ "$l" =~ $RE_PK_SUB ]]; then
            trim "${BASH_REMATCH[1]}"; pat="$REPLY"
            v="${BASH_REMATCH[2]}"
            printf "S${US}%s${US}%s${US}%s${US}%s\n" "$cont" "$pat" "$v" "$((i+1))"
            nsub=$((nsub+1))
            if [[ "$v" == deny ]]; then hd=1; fi
            if [[ "$v" == ask ]]; then ha=1; fi
            if [[ "$pat" == '*' && "$v" == deny ]]; then hs=1; fi
            continue
        fi
    done
    if [[ -n "$cont" ]]; then
        printf "M${US}%s${US}%s${US}%s${US}%s${US}%s${US}%s\n" "$cont" "$cline" "$nsub" "$hd" "$ha" "$hs"
    fi
}

# config_perm_parse -> CP_T (C container | S sub | V scalar), CP_K, CP_P, CP_V, CP_L from opencode.jsonc
config_perm_parse() {
    CP_T=(); CP_K=(); CP_P=(); CP_V=(); CP_L=()
    load_lines "$ROOT/opencode.jsonc"
    local n=${#LINES[@]} s=0 i depth container l k v
    while (( s < n )); do
        if [[ "${LINES[s]}" =~ $RE_CFG_PERM ]]; then
            depth=1; container=""
            for ((i=s+1;i<n;i++)); do
                l="${LINES[i]}"
                if [[ "$l" =~ $RE_CFG_CONT ]]; then
                    container="${BASH_REMATCH[1]}"
                    depth=$((depth+1))
                    CP_T+=(C); CP_K+=("$container"); CP_P+=(""); CP_V+=(map); CP_L+=("$((i+1))")
                    continue
                fi
                if [[ "$l" =~ $RE_CFG_CLOSE ]]; then
                    depth=$((depth-1))
                    if (( depth <= 0 )); then break; fi
                    container=""
                    continue
                fi
                if [[ "$l" =~ $RE_CFG_SUB ]]; then
                    k="${BASH_REMATCH[1]}"; v="${BASH_REMATCH[2]}"
                    if [[ -n "$container" ]]; then
                        CP_T+=(S); CP_K+=("$container"); CP_P+=("$k"); CP_V+=("$v"); CP_L+=("$((i+1))")
                    else
                        CP_T+=(V); CP_K+=("$k"); CP_P+=(""); CP_V+=("$v"); CP_L+=("$((i+1))")
                    fi
                fi
            done
            s=$i
        fi
        s=$((s+1))
    done
}

# test_tool_blocked <agent file> <tool> -> status 0 when the tool is blocked for that agent.
test_tool_blocked() {
    load_agent_doc "$1"
    agent_tools_map
    local tool="$2" j idx=-1 star=-1 rec typ f2 f3 f4 f5 f6 f7
    for ((j=0;j<${#TK[@]};j++)); do
        if [[ "${TK[j]}" == "$tool" ]]; then idx=$j; fi
        if [[ "${TK[j]}" == '*' ]]; then star=$j; fi
    done
    if (( idx >= 0 )) && [[ "${TV[idx]}" == false ]]; then return 0; fi
    if (( star >= 0 )) && [[ "${TV[star]}" == false ]] && (( idx < 0 )); then return 0; fi
    rec="$(perm_parse)"
    while IFS=$US read -r typ f2 f3 f4 f5 f6 f7; do
        if [[ "$typ" == K && "$f2" == "$tool" && "$f3" == deny ]]; then return 0; fi
        if [[ "$typ" == M && "$f2" == "$tool" && "$f7" == 1 ]]; then return 0; fi
    done <<< "$rec"
    return 1
}

# drift_scan -> DR_KIND, DR_NAME, DR_LOCAL, DR_GLOBAL (drift between repo agents and ~/.config copy)
drift_scan() {
    DR_KIND=(); DR_NAME=(); DR_LOCAL=(); DR_GLOBAL=()
    local gdir="$GDIR/agents" f name g a b
    if [[ ! -d "$gdir" ]]; then
        DR_KIND+=(global-absent); DR_NAME+=('.config/opencode/agents'); DR_LOCAL+=(''); DR_GLOBAL+=('')
        return 0
    fi
    while IFS= read -r f; do
        name="${f##*/}"
        rel_of "$f"
        g="$gdir/$name"
        if [[ ! -e "$g" ]]; then
            DR_KIND+=(global-missing); DR_NAME+=("$name"); DR_LOCAL+=("$REPLY"); DR_GLOBAL+=('')
        else
            raw_hash "$f"; a="$REPLY"
            raw_hash "$g"; b="$REPLY"
            if [[ "$a" != "$b" ]]; then
                DR_KIND+=(content-drift); DR_NAME+=("$name"); DR_LOCAL+=("$REPLY"); DR_GLOBAL+=('')
            fi
        fi
    done < <(agent_files)
    local gf gname
    while IFS= read -r gf; do
        gname="${gf##*/}"
        if [[ "$gname" == README.md ]]; then continue; fi
        if [[ ! -f "$ROOT/.opencode/agents/$gname" ]]; then
            DR_KIND+=(global-extra); DR_NAME+=("$gname"); DR_LOCAL+=(''); DR_GLOBAL+=(".config/opencode/agents/$gname")
        fi
    done < <(find_sorted "$gdir" -maxdepth 1 -type f -name '*.md')
}

# ---------------------------------------------------------------- inventory generation

add_row() {  # add_row <layer> <path> <line> <target> <tool> <effect> <evidence>  -> ROWS_FILE
    local p t tool ev
    san "$2"; p="$REPLY"
    san "$4"; t="$REPLY"
    san "$5"; tool="$REPLY"
    san "$7"; ev="$REPLY"
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "${1#L}" "$1" "$p" "$3" "$t" "$tool" "$6" "$ev" >> "$ROWS_FILE"
}

gen_L1() {
    local f rel base j
    while IFS= read -r f; do
        rel_of "$f"; rel="$REPLY"
        base="${f##*/}"; base="${base%.md}"
        load_agent_doc "$f"
        agent_tools_map
        for ((j=0;j<${#TK[@]};j++)); do
            if [[ "${TV[j]}" == false ]]; then
                add_row L1 "$rel" "${TL[j]}" "$base" "${TK[j]}" deny "tools.${TK[j]}: false"
            fi
        done
        for ((j=0;j<${#TK[@]};j++)); do
            if [[ "${TK[j]}" == '*' && "${TV[j]}" == false ]]; then
                add_row L1 "$rel" "${TL[j]}" "$base" '*' allowlist-absent "tools['*']: false - every tool not listed below is absent"
            fi
        done
    done < <(agent_files)
}

gen_L2() {
    local f rel base out typ f2 f3 f4 f5 f6 f7 eff ev
    while IFS= read -r f; do
        rel_of "$f"; rel="$REPLY"
        base="${f##*/}"; base="${base%.md}"
        load_agent_doc "$f"
        out="$(perm_parse)"
        while IFS=$US read -r typ f2 f3 f4 f5 f6 f7; do
            case "$typ" in
                K)
                    eff=allowlist-absent
                    if [[ "$f3" == deny ]]; then eff=deny; fi
                    if [[ "$f3" == ask ]]; then eff=ask; fi
                    add_row L2 "$rel" "$f4" "$base" "$f2" "$eff" "permission.$f2: $f3"
                    ;;
                M)
                    eff=allowlist-absent
                    if [[ "$f5" == 1 ]]; then eff=deny; elif [[ "$f6" == 1 ]]; then eff=ask; fi
                    ev="permission.$f2: {$f4 sub-rules"
                    if [[ "$f5" == 1 ]]; then ev+=", contains deny"; fi
                    if [[ "$f6" == 1 ]]; then ev+=", contains ask"; fi
                    ev+="}"
                    add_row L2 "$rel" "$f3" "$base" "$f2" "$eff" "$ev"
                    ;;
                S)
                    if [[ "$f4" == deny || "$f4" == ask ]]; then
                        add_row L2 "$rel" "$f5" "$base" "$f2" "$f4" "permission.$f2.\"$f3\": $f4"
                    fi
                    ;;
            esac
        done <<< "$out"
    done < <(agent_files)
}

gen_L3() {
    config_perm_parse
    local n=${#CP_T[@]} i j cnt hd ha eff k
    for ((i=0;i<n;i++)); do
        case "${CP_T[i]}" in
            V)
                eff=allowlist-absent
                if [[ "${CP_V[i]}" == deny ]]; then eff=deny; fi
                if [[ "${CP_V[i]}" == ask ]]; then eff=ask; fi
                add_row L3 opencode.jsonc "${CP_L[i]}" global "${CP_K[i]}" "$eff" "permission.${CP_K[i]}: ${CP_V[i]}"
                ;;
            C)
                k="${CP_K[i]}"; cnt=0; hd=0; ha=0
                for ((j=0;j<n;j++)); do
                    if [[ "${CP_T[j]}" == S && "${CP_K[j]}" == "$k" ]]; then
                        cnt=$((cnt+1))
                        if [[ "${CP_V[j]}" == deny ]]; then hd=1; fi
                        if [[ "${CP_V[j]}" == ask ]]; then ha=1; fi
                    fi
                done
                eff=allowlist-absent
                if (( hd )); then eff=deny; elif (( ha )); then eff=ask; fi
                add_row L3 opencode.jsonc "${CP_L[i]}" global "$k" "$eff" "permission.$k: {$cnt sub-rules}"
                for ((j=0;j<n;j++)); do
                    if [[ "${CP_T[j]}" == S && "${CP_K[j]}" == "$k" ]]; then
                        if [[ "${CP_V[j]}" == deny || "${CP_V[j]}" == ask ]]; then
                            add_row L3 opencode.jsonc "${CP_L[j]}" global "$k" "${CP_V[j]}" "permission.$k.\"${CP_P[j]}\": ${CP_V[j]}"
                        fi
                    fi
                done
                ;;
        esac
    done
}

gen_L4() {
    load_lines "$ROOT/.omo/omo.jsonc"
    local inDis=0 i l
    for ((i=0;i<${#LINES[@]};i++)); do
        l="${LINES[i]}"
        if [[ "$l" =~ $RE_OMO_DIS ]]; then inDis=1; continue; fi
        if (( inDis )); then
            if [[ "$l" == *']'* ]]; then inDis=0; continue; fi
            if [[ "$l" =~ $RE_QUOTED_ITEM ]]; then
                add_row L4 .omo/omo.jsonc "$((i+1))" "${BASH_REMATCH[1]}" agent deny "disabled_agents entry - agent not registered"
            fi
        fi
    done
}

gen_L5() {
    local f rel i l val target
    while IFS= read -r f; do
        rel_of "$f"; rel="$REPLY"
        target="${f%/*}"; target="${target##*/}"
        load_lines "$f"
        for ((i=0;i<${#LINES[@]};i++)); do
            l="${LINES[i]}"
            if [[ "$l" =~ $RE_ALLOWED_TOOLS ]]; then
                trim "${BASH_REMATCH[1]}"; val="$REPLY"
                add_row L5 "$rel" "$((i+1))" "$target" allowed-tools allowlist-absent "allowed-tools: $val - every tool outside this list is absent"
            fi
        done
    done < <(find_sorted "$ROOT/.opencode/skills" -type f -name SKILL.md)
}

gen_hooks() {  # L6: plugin hook registrations (writes to ROWS_FILE)
    local f rel base hook hl eff i
    while IFS= read -r f; do
        rel_of "$f"; rel="$REPLY"
        if [[ "$rel" =~ $RE_TESTPATH ]]; then continue; fi
        base="${f##*/}"; base="${base%.*}"
        load_lines "$f"
        for ((i=0;i<${#LINES[@]};i++)); do
            if [[ "${LINES[i]}" =~ $RE_HOOK ]]; then
                hook="${BASH_REMATCH[1]}"; hl="${hook,,}"
                eff=allowlist-absent
                if [[ "$hl" == tool.execute.before ]]; then eff=deny; fi
                if [[ "$hl" == permission.ask ]]; then eff=ask; fi
                add_row L6 "$rel" "$((i+1))" "$base" "$hook" "$eff" "plugin hook registration: $hook"
            fi
        done
    done < <(find_sorted "$ROOT/.opencode/plugins" -type f \( -name '*.js' -o -name '*.mjs' \))
}

gen_L7() {
    local f rel base start i ev
    shopt -s nocasematch
    while IFS= read -r f; do
        rel_of "$f"; rel="$REPLY"
        base="${f##*/}"; base="${base%.md}"
        load_agent_doc "$f"
        start=0
        if (( FRONT_END >= 0 )); then start=$((FRONT_END+1)); fi
        for ((i=start;i<${#LINES[@]};i++)); do
            if [[ "${LINES[i]}" =~ $RE_L7 ]]; then
                trim "${LINES[i]}"; ev="${REPLY:0:120}"
                add_row L7 "$rel" "$((i+1))" "$base" prompt prompt-hint "$ev"
            fi
        done
    done < <(agent_files)
    shopt -u nocasematch
}

gen_L8() {
    add_row L8 README.md 1560 websearch OPENCODE_ENABLE_EXA env-gate 'value=1 activates the Exa backend; unset => websearch tool absent from the model tool list'
    add_row L8 README.md 1561 websearch OPENCODE_ENABLE_PARALLEL env-gate 'value=1 activates the Parallel backend (takes priority over Exa); unset => absent'
    add_row L8 README.md 1560 websearch EXA_API_KEY env-gate 'optional - raises the rate limit only; does not gate availability'
    add_row L8 README.md 1636 skills OPENCODE_DISABLE_CLAUDE_CODE_SKILLS env-gate 'value=1 disables the ~/.claude skill scan'
    add_row L8 opencode.jsonc 216 subagents subagent_depth depth 'value=2 - primary -> parent -> child nesting is allowed; a 4th level is refused'
}

gen_L9() {
    add_row L9 opencode.jsonc 168 playwright playwright allowlist-absent 'mcp server enabled=true - exposes the playwright_* tool namespace'
    add_row L9 opencode.jsonc 174 chrome-devtools chrome-devtools allowlist-absent 'mcp server enabled=true - exposes the chrome-devtools_* tool namespace'
    add_row L9 opencode.jsonc 185 markmap markmap allowlist-absent 'mcp server enabled=true - exposes the markmap_* tool namespace'
    add_row L9 opencode.jsonc 205 graphify graphify allowlist-absent 'mcp server enabled=true with GRAPHIFY_BACKEND=none - exposes the graphify_* tool namespace'
    add_row L9 opencode.jsonc 167 playwright 'playwright_*' allowlist-absent 'exposed tool namespace: playwright_*'
    add_row L9 opencode.jsonc 167 chrome-devtools 'chrome-devtools_*' allowlist-absent 'exposed tool namespace: chrome-devtools_*'
    add_row L9 opencode.jsonc 167 markmap 'markmap_*' allowlist-absent 'exposed tool namespace: markmap_*'
    add_row L9 opencode.jsonc 167 graphify 'graphify_*' allowlist-absent 'exposed tool namespace: graphify_*'
}

gen_L10() {
    add_row L10 README.md 1634 'opencode run (headless)' 'permission.ask' ask 'headless run auto-rejects a permission request ("permission requested: ...; auto-rejecting") and ends the session'
}

gen_L11() {
    add_row L11 opencode.jsonc 216 subagents subagent_depth depth 'value=2 - maximum nesting depth for task/call_omo_agent spawned sessions'
}

gen_L12() {
    drift_scan
    local i sync_hint='scripts/sync-global-config.ps1'
    case "$(os_kind)" in linux|macos) sync_hint='scripts/sync-global-config.sh' ;; esac
    for ((i=0;i<${#DR_KIND[@]};i++)); do
        case "${DR_KIND[i]}" in
            global-absent)
                add_row L12 .opencode/agents 1 global global-agents-dir allowlist-absent 'L12 drift check skipped: ~/.config/opencode/agents does not exist' ;;
            global-missing)
                add_row L12 "${DR_LOCAL[i]}" 1 "${DR_NAME[i]}" global-copy allowlist-absent "drift: repo agent has no ~/.config/opencode/agents copy (needs $sync_hint)" ;;
            global-extra)
                add_row L12 opencode.jsonc 220 "${DR_NAME[i]}" global-copy allowlist-absent "drift: ${DR_GLOBAL[i]} exists without a repo source (read-only observation)" ;;
            content-drift)
                add_row L12 "${DR_LOCAL[i]}" 1 "${DR_NAME[i]}" global-copy allowlist-absent 'drift: content differs from ~/.config copy' ;;
        esac
    done
}

# gen_inventory <outfile> -- full INVENTORY.jsonl text, one JSON object per line.
gen_inventory() {
    ROWS_FILE="$(mktemp "$WORK/rows.XXXXXX")"
    gen_L1; gen_L2; gen_L3; gen_L4; gen_L5; gen_hooks; gen_L7
    gen_L8; gen_L9; gen_L10; gen_L11; gen_L12
    LC_ALL=C sort -s -t $'\t' -k1,1n -k3,3 -k4,4n -k6,6 "$ROWS_FILE" \
        | jq -Rc 'split("\t") | {layer: .[1], path: .[2], line: (.[3] | tonumber), target: .[4], tool: .[5], effect: .[6], evidence: .[7]}' > "$1"
    rm -f "$ROWS_FILE"
    ROWS_FILE=""
}

# write_baseline <root> -> frozen baseline JSON on stdout (no trailing newline, as the original)
write_baseline() {
    local root="$1" rel h pairs="" first=1
    while IFS= read -r rel; do
        [[ -n "$rel" ]] || continue
        if [[ -f "$root/$rel" ]]; then norm_hash "$root/$rel"; h="$REPLY"; else h=MISSING; fi
        if (( first )); then first=0; else pairs+=","; fi
        pairs+="\"$rel\":\"$h\""
    done < <(printf '%s\n' "${FROZEN_FILES[@]}" | LC_ALL=C sort)
    printf '{"algorithm":"SHA256","files":{%s}}' "$pairs"
}

# ---------------------------------------------------------------- checks

check_surfaces() {
    local p="$ROOT/$STATE_REL/RESTRICTION-SURFACES.md" line id num n
    if [[ ! -f "$p" ]]; then res SURF-FILE false 'RESTRICTION-SURFACES.md missing'; return 0; fi
    local -a ok=() seen=()
    load_lines "$p"
    for line in "${LINES[@]}"; do
        if [[ "$line" =~ $RE_SURF_ROW ]]; then
            id="${BASH_REMATCH[1]}"; num=$((10#${id#L}))
            seen[num]=1
            if [[ "$line" =~ $RE_SURF_REF ]]; then ok[num]=1; else ok[num]=0; fi
        fi
    done
    for ((n=1;n<=12;n++)); do
        if [[ -z "${seen[n]:-}" ]]; then res "SURF-L$n" false 'row missing from table'
        elif [[ "${ok[n]}" == 1 ]]; then res "SURF-L$n" true
        else res "SURF-L$n" false 'row has no file:line reference'
        fi
    done
}

check_inventory() {
    local p="$ROOT/$STATE_REL/INVENTORY.jsonl" gen="$WORK/inventory-check.jsonl"
    gen_inventory "$gen"
    if [[ ! -f "$p" ]]; then res INV-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    if cmp -s "$gen" "$p"; then
        res INV-BYTE-EQUAL true
        res INV-COUNT true
    else
        res INV-BYTE-EQUAL false "generated $(wc -c < "$gen") bytes / committed $(wc -c < "$p") bytes"
    fi
}

# universe -> sorted unique agent names (files, global copies, omo.jsonc entries, built-ins)
universe() {
    {
        local f
        while IFS= read -r f; do f="${f##*/}"; printf '%s\n' "${f%.md}"; done < <(agent_files)
        while IFS= read -r f; do
            f="${f##*/}"
            if [[ "$f" != README.md ]]; then printf '%s\n' "${f%.md}"; fi
        done < <(find_sorted "$GDIR/agents" -maxdepth 1 -type f -name '*.md')
        load_lines "$ROOT/.omo/omo.jsonc"
        local section="" l
        for l in "${LINES[@]}"; do
            if [[ "$l" =~ $RE_OMO_SEC ]]; then section="${BASH_REMATCH[1]}"; continue; fi
            if [[ -z "$section" ]]; then continue; fi
            if [[ "$l" =~ $RE_OMO_CLOSE ]]; then section=""; continue; fi
            if [[ "$section" == disabled_agents ]]; then
                if [[ "$l" =~ $RE_OMO_DIS_ITEM ]]; then printf '%s\n' "${BASH_REMATCH[1]}"; fi
                continue
            fi
            if [[ "$l" =~ $RE_OMO_MAP_ITEM ]]; then printf '%s\n' "${BASH_REMATCH[1]}"; fi
        done
        printf '%s\n' build plan general explore scout OpenCode-Builder
    } | LC_ALL=C sort -u
}

check_agents() {
    local cov="$ROOT/$STATE_REL/AGENT-COVERAGE.md" names name n=0
    if [[ ! -f "$cov" ]]; then res AGENT-COVERAGE-FILE false 'AGENT-COVERAGE.md missing'; return 0; fi
    local -a missing=()
    names="$(universe)"
    while IFS= read -r name; do
        if [[ -z "$name" ]]; then continue; fi
        n=$((n+1))
        if ! grep -qF -- "\`$name\`" "$cov"; then missing+=("$name"); fi
    done <<< "$names"
    if (( ${#missing[@]} == 0 )); then
        res "AGENT-CLASSIFIED-$n" true
    else
        join_by ', ' "${missing[@]}"
        res AGENT-CLASSIFIED false "unclassified: $REPLY"
    fi
}

check_permission_keys() {
    local inv="$ROOT/$STATE_REL/INVENTORY.jsonl" keys f out typ f2 f3 f4 f5 f6 f7 k i
    if [[ ! -f "$inv" ]]; then res PK-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    keys=""
    config_perm_parse
    for ((i=0;i<${#CP_K[@]};i++)); do keys+="${CP_K[i]}"$'\n'; done
    while IFS= read -r f; do
        load_agent_doc "$f"
        out="$(perm_parse)"
        while IFS=$US read -r typ f2 f3 f4 f5 f6 f7; do
            if [[ "$typ" == K || "$typ" == M ]]; then keys+="$f2"$'\n'; fi
        done <<< "$out"
    done < <(agent_files)
    while IFS= read -r k; do
        if [[ -z "$k" ]]; then continue; fi
        if grep -qF -- "\"tool\":\"$k\"" "$inv"; then
            res "PK-$k" true
        else
            res "PK-$k" false 'key not present in INVENTORY.jsonl'
        fi
    done < <(printf '%s' "$keys" | LC_ALL=C sort -u)
}

check_mcp() {
    local inv="$ROOT/$STATE_REL/INVENTORY.jsonl" servers=() i l start=-1 depth t o c s ns
    if [[ ! -f "$inv" ]]; then res MCP-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    load_lines "$ROOT/opencode.jsonc"
    for ((i=0;i<${#LINES[@]};i++)); do
        if [[ "${LINES[i]}" =~ $RE_MCP_HDR ]]; then start=$i; break; fi
    done
    if (( start >= 0 )); then
        depth=1
        for ((i=start+1;i<${#LINES[@]};i++)); do
            l="${LINES[i]}"
            if (( depth == 1 )) && [[ "$l" =~ $RE_MCP_SRV ]]; then servers+=("${BASH_REMATCH[1]}"); fi
            t="${l//[^\{]/}"; o=${#t}
            t="${l//[^\}]/}"; c=${#t}
            depth=$((depth + o - c))
            if (( depth <= 0 )); then break; fi
        done
    fi
    if (( ${#servers[@]} == 0 )); then
        res MCP-NONE false 'no mcp servers parsed from opencode.jsonc'
        return 0
    fi
    while IFS= read -r s; do
        if [[ -z "$s" ]]; then continue; fi
        if grep -qF -- "\"tool\":\"$s\"" "$inv"; then
            res "MCP-$s" true
        else
            res "MCP-$s" false 'server not present in INVENTORY.jsonl'
        fi
        ns=""
        case "$s" in
            playwright) ns=playwright_ ;;
            chrome-devtools) ns=chrome-devtools_ ;;
            markmap) ns=markmap_ ;;
            graphify) ns=graphify_ ;;
        esac
        if [[ -n "$ns" ]]; then
            if grep -qF -- "\"tool\":\"$ns*\"" "$inv"; then
                res "MCP-NS-$s" true
            else
                res "MCP-NS-$s" false 'tool namespace not present in INVENTORY.jsonl'
            fi
        fi
    done < <(printf '%s\n' "${servers[@]}" | LC_ALL=C sort -u)
}

check_env_gates() {
    local inv="$ROOT/$STATE_REL/INVENTORY.jsonl" hit t e v
    if [[ ! -f "$inv" ]]; then res ENV-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    local gates=(
        "OPENCODE_ENABLE_EXA env-gate =1"
        "OPENCODE_ENABLE_PARALLEL env-gate =1"
        "EXA_API_KEY env-gate optional"
        "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS env-gate =1"
        "subagent_depth depth 2"
    )
    local g
    for g in "${gates[@]}"; do
        read -r t e v <<< "$g"
        hit="$(grep -F -m1 -- "$t" "$inv" || true)"
        if [[ -z "$hit" ]]; then
            res "ENV-$t" false 'gate not present in INVENTORY.jsonl'
        elif [[ "$hit" != *"\"effect\":\"$e\""* ]]; then
            res "ENV-$t" false 'gate has wrong effect value'
        elif [[ "$hit" != *"$v"* ]]; then
            res "ENV-$t" false 'gate value/effect text missing'
        else
            res "ENV-$t" true
        fi
    done
}

check_hooks() {
    local inv="$ROOT/$STATE_REL/INVENTORY.jsonl" hf="$WORK/hook-rows.tsv" num layer path line rest needle
    if [[ ! -f "$inv" ]]; then res HOOK-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    : > "$hf"
    ROWS_FILE="$hf"
    gen_hooks
    ROWS_FILE=""
    if [[ ! -s "$hf" ]]; then res HOOK-NONE true; return 0; fi
    while IFS=$'\t' read -r num layer path line rest; do
        needle="\"path\":\"$path\",\"line\":$line"
        if grep -qF -- "$needle" "$inv"; then
            res "HOOK-${path##*/}:$line" true
        else
            res "HOOK-${path##*/}:$line" false 'hook registration not present in INVENTORY.jsonl'
        fi
    done < "$hf"
}

check_prompt_hints() {
    local phrases=("${HINT_PHRASES[@]}") d f t rel wl i lc p lp
    local targets=() hits=() allowed=() line
    if [[ "${AUDIT_HINT_EMPTY:-}" == 1 ]]; then phrases=(); fi
    if (( ${#phrases[@]} == 0 )); then
        res PH-LIST false 'required hint phrase constant list is empty'
        return 0
    fi
    res "PH-LIST-${#phrases[@]}" true
    for d in .opencode/plugins .opencode/agents .opencode/instructions; do
        while IFS= read -r f; do
            case "${f##*.}" in
                js|mjs|md) targets+=("$f") ;;
            esac
        done < <(find_sorted "$ROOT/$d" -type f)
    done
    if [[ -f "$ROOT/AGENTS.md" ]]; then targets+=("$ROOT/AGENTS.md"); fi
    for t in "${targets[@]}"; do
        rel_of "$t"; rel="$REPLY"
        wl=false
        if [[ "$rel" =~ $HINT_WL_RE ]]; then wl=true; fi
        load_lines "$t"
        for ((i=0;i<${#LINES[@]};i++)); do
            lc="${LINES[i]}"; lc="${lc,,}"
            for p in "${phrases[@]}"; do
                lp="${p,,}"
                if [[ "$lc" == *"$lp"* ]]; then
                    line="$rel:$((i+1)) [$p]"
                    if [[ "$wl" == true ]]; then allowed+=("$line"); else hits+=("$line"); fi
                    break
                fi
            done
        done
    done
    if (( ${#hits[@]} == 0 )); then
        res PH-NONE true
    else
        join_by ', ' "${hits[@]:0:8}"
        res PH-NONE false "forbidden hint phrase hits: $REPLY"
    fi
    if (( ${#allowed[@]} > 0 )); then
        res "PH-WHITELIST-${#allowed[@]} ($HINT_WL_REASON)" true
    fi
}

check_probe_matrix() {
    local p="$ROOT/$STATE_REL/runtime-probe.json" want id n cells present missing m neg mcp row a t b got
    if [[ ! -f "$p" ]]; then res PM-RUNTIME-PROBE false 'runtime-probe.json missing'; return 0; fi
    if ! jq -e . "$p" >/dev/null 2>&1; then res PM-PARSE false 'runtime-probe.json is not valid JSON'; return 0; fi
    for want in child grandchild; do
        if [[ "$want" == child ]]; then id=PM-CHILD-6GROUPS; else id=PM-GRANDCHILD-6GROUPS; fi
        n="$(jq --arg c "$want" '[(.classes // [])[] | select(.class == $c)] | length' "$p")"
        if (( n == 0 )); then
            res "$id" false "class $want missing"
            continue
        fi
        cells="$(jq --arg c "$want" '([(.classes // [])[] | select(.class == $c)][0].cells // []) | length' "$p")"
        present="$(jq -r --arg c "$want" '([(.classes // [])[] | select(.class == $c)][0].cells // [])[] | .group' "$p" | LC_ALL=C sort -u)"
        missing=()
        for m in file bash web mcp session delegate; do
            if ! grep -qxF -- "$m" <<< "$present"; then missing+=("$m"); fi
        done
        join_by ',' "${missing[@]}"
        if (( ${#missing[@]} == 0 )) && (( cells >= 6 )); then
            res "$id" true
        else
            res "$id" false "cells=$cells; missing groups: $REPLY"
        fi
    done
    neg="$(jq '[(.classes // [])[] | (.cells // [])[] | select((.available == false) or (.ok == false) or ((.error != null) and ((.error | tostring) != "")))] | length' "$p")"
    mcp="$(jq '[(.classes // [])[] | (.cells // [])[] | select(.group == "mcp")
        | (.called_count // 0) as $c0
        | (.called) as $cv
        | (if ($cv | type) == "boolean" then (if ($cv and $c0 < 1) then 1 else $c0 end)
           else ((if ($cv | type) == "array" then ($cv | length) else 1 end) as $n | if $n > $c0 then $n else $c0 end) end)
        | select(. >= 1)] | length' "$p")"
    if (( neg >= 1 )); then res PM-NEGATIVE-OBS true; else res PM-NEGATIVE-OBS false 'no negative observation'; fi
    if (( mcp >= 1 )); then res PM-MCP-CALLED true; else res PM-MCP-CALLED false 'no mcp cell with called_count>=1 or called=true'; fi

    local expect=(
        "Verifier-Sisyphus.md edit true"
        "Verifier-Sisyphus.md write true"
        "Verifier-Sisyphus.md task true"
        "Verifier-Sisyphus.md webfetch true"
        "Verifier-Sisyphus.md websearch true"
        "Verifier-Team-Lead.md edit true"
        "Verifier-Team-Lead.md write true"
        "Verifier-Team-Lead.md task false"
        "Verifier-Team-Lead.md webfetch true"
        "Verifier-Team-Lead.md websearch true"
        "Verifier-Team-Member.md task true"
        "Verifier-Team-Member.md webfetch true"
        "Verifier-Team-Member.md websearch true"
        "verifier.md task true"
        "verifier.md webfetch true"
        "verifier.md websearch true"
    )
    for row in "${expect[@]}"; do
        read -r a t b <<< "$row"
        id="PM-STATIC-${a%.md}-$t"
        if [[ ! -f "$ROOT/.opencode/agents/$a" ]]; then
            res "$id" false 'agent file missing'
            continue
        fi
        got=false
        if test_tool_blocked "$ROOT/.opencode/agents/$a" "$t"; then got=true; fi
        if [[ "$got" == "$b" ]]; then
            res "$id" true
        else
            res "$id" false "expected blocked=$b got $got"
        fi
    done
}

check_delta() {
    local p="$ROOT/$STATE_REL/DELTA.md" n=0 bad=0 l isdata=0
    if [[ ! -f "$p" ]]; then res DELTA-FILE false 'DELTA.md missing'; return 0; fi
    load_lines "$p"
    shopt -s nocasematch
    for l in "${LINES[@]}"; do
        isdata=0
        if [[ "$l" =~ ^[[:space:]]*[|] ]]; then
            if [[ "$l" =~ $RE_DELTA_SEP || "$l" =~ $RE_DELTA_HDR ]]; then isdata=0; else isdata=1; fi
        elif [[ "$l" =~ $RE_DELTA_BUL ]]; then
            isdata=1
        fi
        if (( isdata )); then
            n=$((n+1))
            if ! [[ "$l" =~ $RE_MARK ]]; then bad=$((bad+1)); fi
        fi
    done
    shopt -u nocasematch
    if (( n == 0 )); then
        res DELTA-ROWS false 'DELTA.md has no data rows'
    elif (( bad == 0 )); then
        res "DELTA-ROWS-$n" true
    else
        res DELTA-ROWS false "$bad row(s) without a resolution marker"
    fi
}

check_fixes() {
    drift_scan
    if (( ${#DR_KIND[@]} == 0 )); then res FIXES-DRIFT true; return 0; fi
    local p="$ROOT/$STATE_REL/FIXES.md" i recorded line up
    if [[ ! -f "$p" ]]; then
        res FIXES-FILE false "${#DR_KIND[@]} global drift item(s) need FIXES.md, which is missing"
        return 0
    fi
    local -a un=()
    for ((i=0;i<${#DR_NAME[@]};i++)); do
        recorded=false
        while IFS= read -r line || [[ -n "$line" ]]; do
            up="${line^^}"
            if [[ "$up" == *PENDING* && "$line" == *"${DR_NAME[i]}"* ]]; then recorded=true; break; fi
        done < "$p"
        if [[ "$recorded" != true ]]; then un+=("${DR_NAME[i]}"); fi
    done
    if (( ${#un[@]} == 0 )); then
        res FIXES-RECORDED true
    else
        join_by ', ' "${un[@]}"
        res FIXES-RECORDED false "drift without a PENDING line: $REPLY"
    fi
}

check_residual() {
    local p="$ROOT/$STATE_REL/INVENTORY.jsonl" idx=0 l o layer effect line path cnt
    local -a bad=()
    if [[ ! -f "$p" ]]; then res RES-FILE false 'INVENTORY.jsonl missing'; return 0; fi
    while IFS= read -r l || [[ -n "$l" ]]; do
        idx=$((idx+1))
        l="${l%$'\r'}"
        if [[ -z "${l//[[:space:]]/}" ]]; then continue; fi
        if ! o="$(printf '%s' "$l" | jq -c . 2>/dev/null)"; then
            bad+=("line $idx: invalid JSON"); continue
        fi
        if ! printf '%s' "$o" | jq -e 'type == "object" and has("layer") and has("path") and has("line") and has("target") and has("tool") and has("effect") and has("evidence")' >/dev/null 2>&1; then
            bad+=("line $idx: missing field"); continue
        fi
        layer="$(printf '%s' "$o" | jq -r '.layer | tostring')"
        if ! [[ "$layer" =~ $RE_LAYER ]]; then bad+=("line $idx: bad layer $layer"); continue; fi
        effect="$(printf '%s' "$o" | jq -r '.effect | tostring')"
        if ! in_list "$effect" "${EFFECT_ENUM[@]}"; then bad+=("line $idx: bad effect $effect"); continue; fi
        line="$(printf '%s' "$o" | jq -r '.line | tostring')"
        if ! [[ "$line" =~ ^-?[0-9]+$ ]] || (( line < 1 )); then bad+=("line $idx: bad line number"); continue; fi
        path="$(printf '%s' "$o" | jq -r '.path | tostring')"
        if [[ ! -e "$ROOT/$path" ]]; then bad+=("line $idx: path missing $path"); continue; fi
        cnt="$(awk 'END { print NR }' "$ROOT/$path")"
        if (( line > cnt )); then bad+=("line $idx: line beyond EOF $path:$line"); continue; fi
    done < "$p"
    if (( ${#bad[@]} == 0 )); then
        res "RES-OK-$idx" true
    else
        join_by '; ' "${bad[@]:0:6}"
        res RES-OK false "$REPLY"
    fi
}

check_frozen() {
    local p="$ROOT/$STATE_REL/frozen-baseline.json" hasgit=false out rel full id want got blob grel gp
    local -a problems
    if [[ ! -f "$p" ]]; then res FROZEN-FILE false 'frozen-baseline.json missing'; return 0; fi
    if ! jq -e . "$p" >/dev/null 2>&1; then res FROZEN-PARSE false 'frozen-baseline.json is not valid JSON'; return 0; fi
    if out="$(git -C "$ROOT" rev-parse --is-inside-work-tree 2>/dev/null </dev/null)" && [[ "$out" == true ]]; then
        hasgit=true
    fi
    while IFS= read -r rel; do
        full="$ROOT/$rel"
        id="FROZEN-${rel##*/}"
        if [[ ! -f "$full" ]]; then res "$id" false 'file missing'; continue; fi
        problems=()
        want="$(jq -r --arg k "$rel" '.files[$k] // ""' "$p")"
        norm_hash "$full"; got="$REPLY"
        if [[ -z "${want// /}" || "${want^^}" == MISSING ]]; then
            problems+=('no baseline hash')
        elif [[ "${want^^}" != "$got" ]]; then
            problems+=('baseline SHA256 changed')
        fi
        if [[ "$hasgit" == true ]]; then
            if git -C "$ROOT" cat-file blob "HEAD:$rel" > "$WORK/blob" 2>/dev/null </dev/null; then
                norm_hash "$WORK/blob"; blob="$REPLY"
                if [[ "$blob" != "$got" ]]; then problems+=('differs from git HEAD blob'); fi
            else
                problems+=('git blob unavailable')
            fi
            grel="$rel"; grel="${grel#.opencode/}"
            gp="$GDIR/$grel"
            if [[ ! -f "$gp" ]]; then
                problems+=('global copy missing')
            else
                norm_hash "$gp"
                if [[ "$REPLY" != "$got" ]]; then problems+=('differs from global copy'); fi
            fi
        fi
        if (( ${#problems[@]} == 0 )); then
            res "$id" true
        else
            join_by '; ' "${problems[@]}"
            res "$id" false "$REPLY"
        fi
    done < <(printf '%s\n' "${FROZEN_FILES[@]}" | LC_ALL=C sort)
}

check_scope() {
    local sdir="$ROOT/$STATE_REL" f rel leaf a ok
    local -a extra=() changed=()
    if [[ -d "$sdir" ]]; then
        while IFS= read -r f; do
            rel_of "$f"; rel="$REPLY"
            leaf="${rel##*/}"
            ok=false
            for a in "${ALLOWED_ARTIFACTS[@]}"; do
                if [[ "$rel" == "$a" ]]; then ok=true; break; fi
            done
            if [[ "$rel" == "$STATE_REL/runtime/"* || "$leaf" == runtime* ]]; then ok=true; fi
            if [[ "$rel" == "$STATE_REL"/w[0-9]*.log ]]; then ok=true; fi
            if [[ "$ok" != true ]]; then extra+=("$rel"); fi
        done < <(find "$sdir" -type f | LC_ALL=C sort)
    fi
    if (( ${#extra[@]} == 0 )); then
        res SCOPE-ARTIFACTS true
    else
        join_by ', ' "${extra[@]}"
        res SCOPE-ARTIFACTS false "files outside write scope: $REPLY"
    fi
    local basep="$ROOT/$STATE_REL/frozen-baseline.json" rel full want got
    if [[ ! -f "$basep" ]]; then res SCOPE-READONLY false 'frozen-baseline.json missing'; return 0; fi
    for rel in "${READONLY_AGENTS[@]}"; do
        full="$ROOT/$rel"
        if [[ ! -f "$full" ]]; then changed+=("$rel (missing)"); continue; fi
        want="$(jq -r --arg k "$rel" '.files[$k] // ""' "$basep")"
        norm_hash "$full"; got="$REPLY"
        if [[ "${want^^}" != "$got" ]]; then changed+=("$rel"); fi
    done
    if (( ${#changed[@]} == 0 )); then
        res SCOPE-READONLY true
    else
        join_by ', ' "${changed[@]}"
        res SCOPE-READONLY false "read-only agent changed: $REPLY"
    fi
}

check_repro() {
    local a="$WORK/repro-a.jsonl" b="$WORK/repro-b.jsonl" p="$ROOT/$STATE_REL/INVENTORY.jsonl"
    gen_inventory "$a"
    gen_inventory "$b"
    if cmp -s "$a" "$b"; then
        res REPRO-DETERMINISTIC true
    else
        res REPRO-DETERMINISTIC false 'two generator runs differ'
    fi
    if [[ -f "$p" ]]; then
        if cmp -s "$a" "$p"; then
            res REPRO-MATCHES-COMMITTED true
        else
            res REPRO-MATCHES-COMMITTED false 'committed INVENTORY.jsonl differs from a fresh generation'
        fi
    else
        res REPRO-MATCHES-COMMITTED false 'INVENTORY.jsonl missing'
    fi
}

check_sync() {
    if [[ ! -d "$GDIR" ]]; then res SYNC-GLOBAL false "global config dir missing: $GDIR"; return 0; fi
    local -a PG=() PN=() PSRC=() PD=()
    local f rel sub gins grel rel2 name
    while IFS= read -r f; do
        PG+=(agents); PN+=("${f##*/}"); PSRC+=("$f"); PD+=("$GDIR/agents/${f##*/}")
    done < <(agent_files)
    for rel in .opencode/plugins/parallel-sisyphus.js .opencode/plugins/parallel-sisyphus/core.mjs .opencode/plugins/verifier-engine.js; do
        if [[ -f "$ROOT/$rel" ]]; then
            grel="${rel#.opencode/plugins/}"
            PG+=(plugins); PN+=("$grel"); PSRC+=("$ROOT/$rel"); PD+=("$GDIR/plugins/$grel")
        fi
    done
    if [[ -d "$ROOT/.opencode/plugins/verifier-engine" ]]; then
        while IFS= read -r f; do
            rel_of "$f"; rel2="$REPLY"
            sub="${rel2#.opencode/plugins/verifier-engine/}"
            PG+=(plugins); PN+=("verifier-engine/$sub"); PSRC+=("$f"); PD+=("$GDIR/plugins/verifier-engine/$sub")
        done < <(find_sorted "$ROOT/.opencode/plugins/verifier-engine" -type f)
    fi
    if [[ -d "$ROOT/.opencode/instructions" ]]; then
        gins="$GDIR/.opencode/instructions"
        if [[ ! -e "$gins" ]]; then gins="$GDIR/instructions"; fi
        while IFS= read -r f; do
            name="${f##*/}"
            PG+=(instructions); PN+=("$name"); PSRC+=("$f"); PD+=("$gins/$name")
        done < <(find_sorted "$ROOT/.opencode/instructions" -maxdepth 1 -type f -name '*.md')
    fi
    local grp i id n
    local -a diff
    for grp in agents plugins instructions; do
        id="SYNC-${grp^^}"
        n=0; diff=()
        for ((i=0;i<${#PG[@]};i++)); do
            if [[ "${PG[i]}" != "$grp" ]]; then continue; fi
            n=$((n+1))
            if [[ ! -e "${PD[i]}" ]]; then
                diff+=("${PN[i]} (global missing)")
            else
                norm_hash "${PSRC[i]}"; local hs="$REPLY"
                norm_hash "${PD[i]}"
                if [[ "$hs" != "$REPLY" ]]; then diff+=("${PN[i]} (hash differs)"); fi
            fi
        done
        if (( n == 0 )); then
            res "$id" false 'no project files in this group'
        elif (( ${#diff[@]} == 0 )); then
            res "$id-$n" true
        else
            join_by ', ' "${diff[@]}"
            res "$id" false "$REPLY"
        fi
    done
}

# jq program: normalizes agent-tools.json entries and tallies the floor counters.
FLOOR_JQ='
def hasp($o; $k): (($o | type) == "object") and ($o | has($k));
def getp($o; $names):
  if ($names | length) == 0 then null
  elif hasp($o; $names[0]) then $o[$names[0]]
  else getp($o; $names[1:]) end;
def istrue($v): ($v == true) or ((($v | type) == "string") and (($v | ascii_downcase) == "true"));
def tstr($v): if $v == null then "" else ($v | tostring) end;
def blank($s): ($s | gsub("^[[:space:]]+|[[:space:]]+$"; "")) == "";
(if ((type == "object") and has("agents")) then .agents else . end) as $r
| (if ($r | type) == "array" then [ $r[] | select(. != null) | {n: null, e: .} ]
   elif ($r | type) == "object" then
     (if ([ keys[] as $k | (["agent", "name", "id", "webfetch", "websearch", "mcp_tools", "tools"] | any(. == $k)) ] | any)
      then [ {n: getp($r; ["agent", "name", "id"]), e: $r} ]
      else [ to_entries[] | {n: .key, e: .value} ] end)
   else [] end) as $items
| reduce $items[] as $it ({nv: 0, bf: [], bs: [], bm: []};
    (tstr($it.n)) as $n0
    | (if blank($n0) then tstr(getp($it.e; ["agent", "name", "id"])) else $n0 end) as $name
    | if blank($name) then .
      elif ([ $va[] | ascii_downcase ] | any(. == ($name | ascii_downcase))) then .
      elif (((tstr(getp($it.e; ["role"]))) | ascii_downcase) as $role | ($role == "verify" or $role == "verifier")) then .
      else
        (getp($it.e; ["tools"])) as $tools
        | (getp($it.e; ["webfetch"])) as $wf0
        | (if ($wf0 == null and $tools != null) then getp($tools; ["webfetch"]) else $wf0 end) as $wf
        | (getp($it.e; ["websearch"])) as $ws0
        | (if ($ws0 == null and $tools != null) then getp($tools; ["websearch"]) else $ws0 end) as $ws
        | (getp($it.e; ["mcp_tools", "mcp"])) as $mcp
        | (if $mcp == null then 0
           elif ($mcp | type) == "array" then ($mcp | length)
           elif ($mcp | type) == "string" then (if blank($mcp) then 0 else 1 end)
           elif ($mcp | type) == "object" then ($mcp | length)
           else 0 end) as $mc
        | .nv += 1
        | (if istrue($wf) then . else .bf += [$name] end)
        | (if istrue($ws) then . else .bs += [$name] end)
        | (if $mc < 1 then .bm += [$name] else . end)
      end)
| [ (.nv | tostring), (.bf | join(", ")), (.bs | join(", ")), (.bm | join(", ")) ] | join("\u001f")
'

check_floor() {
    local p="$ROOT/$STATE_REL/agent-tools.json" p2="$ROOT/agent-tools.json" line nv bf bs bm star
    if [[ ! -f "$p" ]]; then
        if [[ -f "$p2" ]]; then p="$p2"; else res FLOOR-FILE false 'agent-tools.json missing'; return 0; fi
    fi
    if ! jq -e . "$p" >/dev/null 2>&1; then res FLOOR-PARSE false 'agent-tools.json is not valid JSON'; return 0; fi
    local va_json
    va_json="$(printf '%s\n' "${VERIFICATION_AGENTS[@]}" | jq -Rs 'split("\n") | map(select(length > 0))')"
    line="$(jq -r --argjson va "$va_json" "$FLOOR_JQ" "$p")"
    IFS=$US read -r nv bf bs bm <<< "$line"
    if (( nv == 0 )); then
        res FLOOR-COUNT false 'no non-verification agents found'
        return 0
    fi
    res "FLOOR-COUNT-$nv" true
    if [[ -z "$bf" ]]; then res FLOOR-WEBFETCH true; else res FLOOR-WEBFETCH false "webfetch not true: $bf"; fi
    if [[ -z "$bs" ]]; then res FLOOR-WEBSEARCH true; else res FLOOR-WEBSEARCH false "websearch not true: $bs"; fi
    if [[ -z "$bm" ]]; then res FLOOR-MCP true; else res FLOOR-MCP false "mcp_tools empty: $bm"; fi
    star="$({ grep -oE '"[*]"[[:space:]]*:[[:space:]]*false' "$p" || true; } | wc -l)"
    star="${star//[[:space:]]/}"
    if (( star == 0 )); then
        res FLOOR-STAR-FALSE true
    else
        res FLOOR-STAR-FALSE false "$star occurrence(s) of \"*\": false"
    fi
}

check_tests() {
    local dir="$ROOT/.opencode/plugins/parallel-sisyphus/test" f hits line
    local -a viol=()
    if [[ ! -d "$dir" ]]; then res TESTS-DIR false 'parallel-sisyphus/test missing'; return 0; fi
    while IFS= read -r f; do
        hits="$(grep -inP '(?i)^(?=.*webfetch)(?=.*(?:allow\s*,\s*false|allow\s*===\s*false|allow\b[^;]*\bfalse\b|"deny"))' "$f" || true)"
        while IFS= read -r line; do
            if [[ -z "$line" ]]; then continue; fi
            viol+=("$(basename "$f"):${line%%:*}")
        done <<< "$hits"
    done < <(find_sorted "$dir" -type f \( -name '*.mjs' -o -name '*.js' \))
    if (( ${#viol[@]} == 0 )); then
        res TESTS-WEBFETCH-DENY true
    else
        join_by ', ' "${viol[@]:0:8}"
        res TESTS-WEBFETCH-DENY false "${#viol[@]} line(s) assert webfetch deny: $REPLY"
    fi
}

check_probe_stability() {
    local probe="$ROOT/scripts/probe-agent-tools.sh" tmp i c webok=0 n f
    local -a codes=()
    if [[ ! -f "$probe" ]]; then res STAB-PROBE-FILE false 'scripts/probe-agent-tools.sh missing'; return 0; fi
    if [[ "$ALLOW_LIVE" != true ]]; then
        SKIPPED=1
        printf 'SKIP STAB-PROBE live probe not run: rerun with --allow-live-probe (launches 3 opencode agent runs; LLM calls and quota)\n'
        return 0
    fi
    tmp="$WORK/stab"
    mkdir -p "$tmp"
    for i in 1 2 3; do
        (
            rc=0
            timeout -k 10 330 bash "$probe" --run --agent Verifier-Worker --tools webfetch,websearch \
                --out "$tmp/stab-$i.json" --runtime-dir "$tmp/rt-$i" --cwd "$ROOT" --run-timeout-sec 240 \
                </dev/null >"$tmp/child-$i.log" 2>&1 || rc=$?
            printf '%s\n' "$rc" > "$tmp/code-$i"
        ) &
    done
    wait
    for i in 1 2 3; do
        c="$(cat "$tmp/code-$i" 2>/dev/null || echo -1)"
        codes+=("$c")
    done
    local okc=0
    for c in "${codes[@]}"; do
        if [[ "$c" == 0 ]]; then okc=$((okc+1)); fi
    done
    if (( okc == 3 )); then
        res STAB-PROCESS-3 true
    else
        join_by ',' "${codes[@]}"
        res STAB-PROCESS false "exit codes: $REPLY"
    fi
    for i in 1 2 3; do
        f="$tmp/stab-$i.json"
        if [[ ! -f "$f" ]]; then continue; fi
        if ! jq -e . "$f" >/dev/null 2>&1; then continue; fi
        n="$(jq '[(.classes // [])[] | (.cells // [])[] | select(.group == "web" and .ok == true)
            | (.called_count // 0) as $c | (if $c >= 1 then $c else ((.called_tools // []) | length) end)] | add // 0' "$f")"
        webok=$((webok + n))
    done
    if (( webok >= 6 )); then
        res "STAB-WEB-$webok" true
    else
        res STAB-WEB false "web tool observations ok=$webok (expected 6)"
    fi
}

# Cross-project cell readers (shared by the control and post snapshots).
CP_JQ_DEFS='
def cells:
  ( [ (.classes // [])[]? | (.cells // [])[]? | select(. != null) ]
    + [ (.cells // [])[]? | select(. != null) ] ) as $c
  | if (($c | length) == 0) and (type == "object") then
      [ to_entries[] | select(.value | type == "object")
        | select((.value | has("available")) or (.value | has("called")))
        | {group: .key, available: .value.available, called: .value.called, called_count: .value.called_count, tools: .value.tools} ]
    else $c end;
def truthy: (. == true) or ((type == "string") and (ascii_downcase == "true")) or (. == 1);
def isweb: (.group == "web") or (.group == "webfetch") or (.group == "websearch");
'

check_cross_project() {
    local state="$ROOT/$STATE_REL" ctrl post nweb navail wcalled mcalled
    ctrl="$state/cross-project-control.json"
    post="$state/cross-project-post.json"
    if [[ ! -f "$ctrl" ]]; then
        res CP-CONTROL-FILE false 'cross-project-control.json missing'
    elif ! jq -e . "$ctrl" >/dev/null 2>&1; then
        res CP-CONTROL-PARSE false 'control json invalid'
    else
        nweb="$(jq -r "$CP_JQ_DEFS"' [cells[] | select(isweb)] | length' "$ctrl")"
        navail="$(jq -r "$CP_JQ_DEFS"' [cells[] | select(isweb) | select(.available | truthy)] | length' "$ctrl")"
        if (( nweb > 0 && navail == 0 )); then
            res CP-CONTROL-WEB true
        else
            res CP-CONTROL-WEB false "expected web available=false; cells=$nweb available=$navail"
        fi
    fi
    if [[ ! -f "$post" ]]; then
        res CP-POST-FILE false 'cross-project-post.json missing'
    elif ! jq -e . "$post" >/dev/null 2>&1; then
        res CP-POST-PARSE false 'post json invalid'
    else
        wcalled="$(jq -r "$CP_JQ_DEFS"' [cells[] | select(isweb) | select(.called | truthy)] | length' "$post")"
        mcalled="$(jq -r "$CP_JQ_DEFS"' [cells[] | select(.group == "mcp") | select(.called | truthy)] | length' "$post")"
        if (( wcalled > 0 )); then res CP-POST-WEB true; else res CP-POST-WEB false 'no web cell with called=true'; fi
        if (( mcalled > 0 )); then res CP-POST-MCP true; else res CP-POST-MCP false 'no mcp cell with called=true'; fi
    fi
}

# copy_fixture <src> <dst> -- agents, non-test plugin sources, and the two JSONC configs.
copy_fixture() {
    mkdir -p "$2/.opencode/agents" "$2/.omo" "$2/.opencode/plugins"
    local f rel sub
    for f in "$1"/.opencode/agents/*.md; do
        if [[ -f "$f" ]]; then cp "$f" "$2/.opencode/agents/"; fi
    done
    while IFS= read -r f; do
        rel="${f#"$1"/}"
        if [[ "$rel" =~ $RE_TESTPATH ]]; then continue; fi
        sub="${rel#.opencode/plugins/}"
        mkdir -p "$2/.opencode/plugins/$(dirname "$sub")"
        cp "$f" "$2/.opencode/plugins/$sub"
    done < <(find_sorted "$1/.opencode/plugins" -type f \( -name '*.js' -o -name '*.mjs' \))
    cp "$1/opencode.jsonc" "$2/opencode.jsonc"
    cp "$1/.omo/omo.jsonc" "$2/.omo/omo.jsonc"
}

# run_child <root> <check> -> CHILD_RC (exit code of this script run against another root)
run_child() {
    CHILD_RC=0
    bash "$SCRIPT_PATH" --root "$1" --check "$2" >/dev/null 2>&1 || CHILD_RC=$?
}

selftest_case() {  # selftest_case <id> <clean rc> <clean check name> <mutated rc>
    if (( $2 != 0 )); then
        res "$1" false "clean fixture did not pass $3: exit $2"
    elif (( $4 == 1 )); then
        res "$1" true
    else
        res "$1" false "expected exit 1, got $4"
    fi
}

check_selftest() {
    local tmp="$WORK/selftest" state agent orig inv invorig delta dorig
    local clean_frozen clean_inv clean_delta clean_hint r1 r2 r3 r4 i n close seen
    rm -rf "$tmp"
    mkdir -p "$tmp"
    if ! copy_fixture "$ROOT" "$tmp"; then
        res SELFTEST-ERROR false 'fixture copy failed'
        return 0
    fi
    state="$tmp/$STATE_REL"
    mkdir -p "$state"
    write_baseline "$tmp" > "$state/frozen-baseline.json"
    # The generators read $ROOT, so point it at the fixture while generating the fixture's inventory.
    local real_root="$ROOT"
    ROOT="$tmp"
    gen_inventory "$state/INVENTORY.jsonl"
    ROOT="$real_root"
    printf '%s\n' '# DELTA' '' '| ID | item | status |' '|----|------|--------|' \
        '| D1 | agent tools | RESOLVED |' '| D2 | inventory | RESOLVED |' > "$state/DELTA.md"

    # Baseline sanity: each check must pass on the clean fixture before a defect is injected.
    run_child "$tmp" Frozen;       clean_frozen=$CHILD_RC
    run_child "$tmp" Inventory;    clean_inv=$CHILD_RC
    run_child "$tmp" Delta;        clean_delta=$CHILD_RC
    CHILD_RC=0
    AUDIT_HINT_EMPTY='' bash "$SCRIPT_PATH" --root "$tmp" --check PromptHints >/dev/null 2>&1 || CHILD_RC=$?
    clean_hint=$CHILD_RC

    # Mutation 1: add "webfetch: false" to the read-only Verifier-Sisyphus front matter.
    agent="$tmp/.opencode/agents/Verifier-Sisyphus.md"
    orig="$WORK/selftest-agent.orig"
    cp "$agent" "$orig"
    load_lines "$agent"
    n=${#LINES[@]}; close=-1; seen=0
    for ((i=0;i<n;i++)); do
        trim "${LINES[i]}"
        if [[ "$REPLY" == --- ]]; then
            seen=$((seen+1))
            if (( seen == 2 )); then close=$i; break; fi
        fi
    done
    if (( close < 0 )); then close=$n; fi
    {
        for ((i=0;i<n;i++)); do
            if (( i == close )); then printf '%s\n' '  webfetch: false'; fi
            printf '%s\n' "${LINES[i]}"
        done
    } > "$agent"
    run_child "$tmp" Frozen; r1=$CHILD_RC
    cp "$orig" "$agent"
    selftest_case SELFTEST-1-AGENT-MUTATION "$clean_frozen" Frozen "$r1"

    # Mutation 2: drop the first non-blank INVENTORY row.
    inv="$state/INVENTORY.jsonl"
    invorig="$WORK/selftest-inv.orig"
    cp "$inv" "$invorig"
    awk 'BEGIN { done = 0 } { if (!done && $0 ~ /[^[:space:]]/) { done = 1; next } print }' "$invorig" > "$inv"
    run_child "$tmp" Inventory; r2=$CHILD_RC
    cp "$invorig" "$inv"
    selftest_case SELFTEST-2-INVENTORY-LINE "$clean_inv" Inventory "$r2"

    # Mutation 3: strip every RESOLVED marker from DELTA.md.
    delta="$state/DELTA.md"
    dorig="$WORK/selftest-delta.orig"
    cp "$delta" "$dorig"
    sed 's/RESOLVED//g' "$dorig" > "$delta"
    run_child "$tmp" Delta; r3=$CHILD_RC
    cp "$dorig" "$delta"
    selftest_case SELFTEST-3-DELTA-MARKER "$clean_delta" Delta "$r3"

    # Mutation 4: empty the hint phrase list through the test-only switch.
    CHILD_RC=0
    AUDIT_HINT_EMPTY=1 bash "$SCRIPT_PATH" --root "$tmp" --check PromptHints >/dev/null 2>&1 || CHILD_RC=$?
    r4=$CHILD_RC
    selftest_case SELFTEST-4-HINT-LIST "$clean_hint" PromptHints "$r4"

    rm -rf "$tmp"
}

# ---------------------------------------------------------------- dispatch

case "$CHECK" in
    Surfaces) check_surfaces ;;
    Inventory)
        if [[ "$EMIT" == true ]]; then
            mkdir -p "$ROOT/$STATE_REL"
            gen_inventory "$ROOT/$STATE_REL/INVENTORY.jsonl"
            res EMIT-INVENTORY true
        else
            check_inventory
        fi
        ;;
    Agents) check_agents ;;
    PermissionKeys) check_permission_keys ;;
    Mcp) check_mcp ;;
    EnvGates) check_env_gates ;;
    Hooks) check_hooks ;;
    PromptHints) check_prompt_hints ;;
    ProbeMatrix) check_probe_matrix ;;
    Delta) check_delta ;;
    Fixes) check_fixes ;;
    Residual) check_residual ;;
    Frozen)
        if [[ "$EMIT" == true ]]; then
            mkdir -p "$ROOT/$STATE_REL"
            write_baseline "$ROOT" > "$ROOT/$STATE_REL/frozen-baseline.json"
            res EMIT-BASELINE true
        else
            check_frozen
        fi
        ;;
    Scope) check_scope ;;
    SelfTest) check_selftest ;;
    Repro) check_repro ;;
    Sync) check_sync ;;
    Floor) check_floor ;;
    Tests) check_tests ;;
    ProbeStability) check_probe_stability ;;
    CrossProject) check_cross_project ;;
esac

if (( FAILED )); then exit 1; fi
if (( SKIPPED )); then exit 2; fi
exit 0
