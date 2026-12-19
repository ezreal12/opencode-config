#!/bin/bash
# shellcheck disable=SC2034  # tool/new_args/saw_prompt are pre-existing dead variables; left unchanged
# opencode-shim.sh — Adapter translating frankbria/ralph's claude-CLI args
# to OpenCode args. Verified against:
#  - ralph_loop.sh line 1538-1627 (build_claude_command, after our patch)
#  - OpenCode CLI docs v1.18.x
#  - 'claude -p' input format: -p <prompt>, --model X, --effort X
#
# Pair with .ralphrc setting (scripts/install-frankbria.sh writes this for you):
#   CLAUDE_CODE_CMD="<absolute path to>/opencode-shim.sh"
#   e.g. CLAUDE_CODE_CMD="$HOME/Scripts/opencode-shim.sh"
#
# Agent: OPENCODE_AGENT defaults to OpenCode-Builder (AGENTS.md section 2). Do not use 'build':
#   it is a subagent in this setup and fails with `default agent "build" is a subagent`.
#
# frankbria will invoke this with assembled CLAUDE_CMD_ARGS as "$@" elements.
# We parse and translate to OpenCode's CLI surface.

set -euo pipefail

# Defaults — can be overridden by env vars set in .ralphrc
OPENCODE_BIN="${OPENCODE_BIN:-opencode}"
OPENCODE_MODEL="${OPENCODE_MODEL:-}"
OPENCODE_AGENT="${OPENCODE_AGENT:-OpenCode-Builder}"   # default agent (AGENTS.md section 2; 'build' is a subagent here and fails)
OPENCODE_AUTO="${OPENCODE_AUTO:-1}"        # --auto (auto-approve permissions)
OPENCODE_FORMAT="${OPENCODE_FORMAT:-json}"

# Parsed args (collected while walking $@)
model="$OPENCODE_MODEL"
agent="$OPENCODE_AGENT"
variant=""
prompt=""
allowed_tools=()    # ignored but consumed to keep positional arg logic sane
tool=""
saw_prompt=false

consume_arg() {
    # helper: yes/no for whether to skip current $1
    case "$1" in
        --model) [[ $# -ge 2 ]] && { model="$2"; return 1; } ;;
        --effort|--variant) [[ $# -ge 2 ]] && { variant="$2"; return 1; } ;;
        --allowedTools|--allowed-tools) [[ $# -ge 2 ]] && { tool="$2"; allowed_tools+=("$2"); return 1; } ;;
        -p|--prompt) [[ $# -ge 2 ]] && { prompt="$2"; saw_prompt=true; return 1; } ;;
        --resume|--append-system-prompt|--output-format|--dangerously-skip-permissions) [[ $# -ge 2 ]] && return 1 ;;
    esac
    return 0
}

# Walk args twice:
# Pass 1 — find the -p prompt (if any) and model overrides
new_args=()
i=1
while [[ $i -le $# ]]; do
    arg="${!i}"
    if [[ "$arg" == "-p" ]]; then
        next=$((i+1))
        if [[ $next -le $# ]]; then
            prompt="${!next}"
            saw_prompt=true
            i=$((next+1))
            continue
        fi
    elif [[ "$arg" == "--model" ]]; then
        next=$((i+1))
        if [[ $next -le $# ]]; then
            model="${!next}"
            i=$((next+1))
            continue
        fi
    elif [[ "$arg" == "--effort" ]]; then
        next=$((i+1))
        if [[ $next -le $# ]]; then
            variant="${!next}"
            i=$((next+1))
            continue
        fi
    elif [[ "$arg" == "--allowedTools" ]] || [[ "$arg" == "--allowed-tools" ]]; then
        # Skip tool list (opencode uses permission config, not CLI flag)
        next=$((i+1))
        i=$((next+1))
        continue
    elif [[ "$arg" == "--allowedTools,"* ]] || [[ "$arg" == "--allowed-tools"* ]]; then
        # frankbria split by comma — tools as separate array elements
        # tool strings like "Bash(git *)", "Write", "Read" — just drop them
        i=$((i+1))
        continue
    elif [[ "$arg" == "--resume" ]] || [[ "$arg" == "--append-system-prompt" ]] || [[ "$arg" == "--output-format" ]] || [[ "$arg" == "--dangerously-skip-permissions" ]]; then
        # Skip these flags and their values
        next=$((i+1))
        i=$((next+1))
        continue
    fi
    i=$((i+1))
done

# Build opencode invocation
opencode_cmd=("$OPENCODE_BIN" "run")

# Format
if [[ -n "$OPENCODE_FORMAT" ]]; then
    opencode_cmd+=("--format" "$OPENCODE_FORMAT")
fi

# Variant (--variant for reasoning effort)
if [[ -n "$variant" ]]; then
    opencode_cmd+=("--variant" "$variant")
fi

# Model (only when set; empty uses OpenCode's default/recent model)
if [[ -n "$model" ]]; then
    opencode_cmd+=("--model" "$model")
fi

# Agent
if [[ -n "$agent" ]]; then
    opencode_cmd+=("--agent" "$agent")
fi

# Auto approve
if [[ "$OPENCODE_AUTO" == "1" ]]; then
    opencode_cmd+=("--auto")
fi

# Prompt — positional last
if [[ -n "$prompt" ]]; then
    opencode_cmd+=("$prompt")
fi

# Execute OpenCode
exec "${opencode_cmd[@]}"
