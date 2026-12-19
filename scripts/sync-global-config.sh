#!/usr/bin/env bash
# scripts/sync-global-config.sh
# shellcheck disable=SC2034  # SCRIPT_TAG/DRY_RUN/VERBOSE are read by lib/common.sh; PROGRESS_FILES is read via nameref
# ────────────────────────────────────────────────────────────────────
# Sync user `~/.config/opencode/opencode.jsonc` from project `opencode.jsonc`
# (source-of-truth). Linux/Ubuntu port of scripts/sync-global-config.ps1.
#
# Why this exists:
#   README §3 Quick start copies opencode.jsonc to the global config dir ONCE.
#   After that, any project-level changes (e.g. default_agent swap, plugin
#   addition, MCP server pinning) only land in the project config. Other
#   working directories continue to use the stale global copy, so:
#     - default_agent: "Sisyphus - ultraworker" persists everywhere except this repo
#     - new MCP servers (e.g. playwright) don't appear in other projects
#     - the omO plugin block doesn't include sisyphus_agent / agent_order overrides
#   This script enforces project-as-source-of-truth and rewrites the global
#   config so the latest project settings apply from any working directory.
#
# Idempotent: safe to run multiple times. Backs up the existing global
# config to `<config-dir>/opencode.jsonc.bak.<timestamp>` before overwriting.
# Backup rotation is the same as the .ps1: before each new backup, all but
# the 3 newest `opencode.jsonc.bak.*` files are deleted.
#
# Usage:
#   ./scripts/sync-global-config.sh             # sync + verify
#   ./scripts/sync-global-config.sh --dry-run   # show diff only, do not write
#   ./scripts/sync-global-config.sh --verbose
#   ./scripts/sync-global-config.sh --verify    # compare verifier v3 + progress SHA256 only
#
# Companion script: scripts/sync-omo-user.sh (syncs ~/.omo/omo.jsonc)
# For both, run: ./scripts/sync-all.sh   (one-shot convenience wrapper)
#
# Linux notes:
#   - Config dir: $XDG_CONFIG_HOME/opencode or ~/.config/opencode (common.sh).
#   - The .ps1 wrote a UTF-8 BOM for PowerShell 5.1. Linux does not need it, so
#     this port writes a plain copy.
#   - The plugin export gate runs bun if present, otherwise node. Node cannot
#     import the ESM .js plugins, so without bun the gate fails closed and
#     nothing is synced.

set -euo pipefail

SCRIPT_TAG="sync-global-config"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

KEEP_BACKUP_COUNT=3
VERIFY=false

usage() {
    cat <<'EOF'
Usage: scripts/sync-global-config.sh [options]

Sync ~/.config/opencode/opencode.jsonc (and instructions, plugins, agents,
AGENTS.md) from the project source-of-truth.

Options:
  --dry-run   show what would change, write nothing
  --verbose   extra logging
  --verify    compare verifier v3 + verifier-progress files (SHA256) and exit
  -h, --help  show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        --verify) VERIFY=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
    shift
done

PROJECT_ROOT="$REPO_ROOT"
PROJECT_CONFIG="$PROJECT_ROOT/opencode.jsonc"
USER_CONFIG_DIR="$(opencode_config_dir)"
USER_CONFIG="$USER_CONFIG_DIR/opencode.jsonc"
VERIFIER_BACKUP_ROOT="$HOME/.opencode-skill-backups/verifier-loop-v3"

# Entries: "<label>|<path under project root>|<path under user config dir>"
VERIFIER_FILES=(
    "verifier-loop-controller.js|.opencode/plugins/verifier-loop-controller.js|plugins/verifier-loop-controller.js"
    "Verifier-Team-Lead.md|.opencode/agents/Verifier-Team-Lead.md|agents/Verifier-Team-Lead.md"
    "Verifier-Team-Member.md|.opencode/agents/Verifier-Team-Member.md|agents/Verifier-Team-Member.md"
    "verifier-team-loop/SKILL.md|.opencode/skills/verifier-team-loop/SKILL.md|skills/verifier-team-loop/SKILL.md"
)

# Companion verifier-progress files. Kept separate from VERIFIER_FILES so the v3
# four-file (4/4) check stays unchanged.
PROGRESS_FILES=(
    "verifier-progress/SKILL.md|.opencode/skills/verifier-progress/SKILL.md|skills/verifier-progress/SKILL.md"
    "verifier-progress-guard.js|.opencode/plugins/verifier-progress-guard.js|plugins/verifier-progress-guard.js"
    "verifier-progress-guard-core.mjs|.opencode/plugins/verifier-progress-guard-core.mjs|plugins/verifier-progress-guard-core.mjs"
)

# Behavior-constraint plugins. opencode.jsonc lists them as '.opencode/plugins/X.js',
# which OpenCode resolves relative to the config dir, so the copies must live
# under <config-dir>/.opencode/plugins/ (NOT <config-dir>/plugins/).
BEHAVIOR_FILES=(
    "outlines-tools.js|.opencode/plugins/outlines-tools.js|.opencode/plugins/outlines-tools.js"
    "instructor-tools.js|.opencode/plugins/instructor-tools.js|.opencode/plugins/instructor-tools.js"
    "guardrails-validator.js|.opencode/plugins/guardrails-validator.js|.opencode/plugins/guardrails-validator.js"
    "sycophancy-defense.js|.opencode/plugins/sycophancy-defense.js|.opencode/plugins/sycophancy-defense.js"
)

sha256_of() { sha256sum "$1" | cut -d' ' -f1; }

same_file() { [[ -f "$1" && -f "$2" ]] && cmp -s "$1" "$2"; }

timestamp_utc() { date -u +%Y-%m-%dT%H-%M-%S-%3NZ; }

# prune_backups <dir> <name-prefix> <keep>
# Deletes every file named <prefix>* except the <keep> newest. Timestamps are
# fixed-width, so reverse name order equals newest-first order.
prune_backups() {
    local dir="$1" prefix="$2" keep="$3" old
    shopt -s nullglob
    local -a files=("$dir/$prefix"*)
    shopt -u nullglob
    if (( ${#files[@]} <= keep )); then
        return 0
    fi
    while IFS= read -r old; do
        [[ -n "$old" ]] || continue
        rm -f -- "$old"
        log_verbose "  Pruned old backup: $(basename "$old")"
    done < <(printf '%s\n' "${files[@]}" | sort -r | tail -n +"$((keep + 1))")
}

# verify_set <array-name> <summary-label>  -> sets LAST_BAD to the mismatch count
verify_set() {
    local -n _entries="$1"
    local summary="$2" ok=0 bad=0 entry label src dst srcp dstp h_src h_dst
    for entry in "${_entries[@]}"; do
        IFS='|' read -r label src dst <<<"$entry"
        srcp="$PROJECT_ROOT/$src"
        dstp="$USER_CONFIG_DIR/$dst"
        if [[ ! -f "$srcp" ]]; then
            log_info "  FAIL $label: repo file missing"
            bad=$((bad + 1))
            continue
        fi
        if [[ ! -f "$dstp" ]]; then
            log_info "  FAIL $label: global file missing ($dstp)"
            bad=$((bad + 1))
            continue
        fi
        h_src="$(sha256_of "$srcp")"
        h_dst="$(sha256_of "$dstp")"
        if [[ "$h_src" == "$h_dst" ]]; then
            log_info "  MATCH $label"
            ok=$((ok + 1))
        else
            log_info "  DIFF  $label repo=$h_src global=$h_dst"
            bad=$((bad + 1))
        fi
    done
    log_info "$summary: $ok/${#_entries[@]} MATCH"
    LAST_BAD=$bad
}

# ── Verify-only mode ────────────────────────────────────────────────
if [[ "$VERIFY" == true ]]; then
    log_info "Verifying verifier files (SHA256)"
    verify_set VERIFIER_FILES "Verifier v3"
    v3_bad=$LAST_BAD
    log_info "Verifying verifier-progress files (SHA256)"
    verify_set PROGRESS_FILES "Verifier progress"
    progress_bad=$LAST_BAD
    log_info "Verifying behavior plugins (SHA256)"
    verify_set BEHAVIOR_FILES "Behavior plugins"
    behavior_bad=$LAST_BAD

    if [[ $v3_bad -gt 0 ]]; then
        log_err "FAILED: $v3_bad verifier file(s) differ or are missing."
    fi
    if [[ $progress_bad -gt 0 ]]; then
        log_err "FAILED: $progress_bad verifier-progress file(s) differ or are missing."
    fi
    if [[ $behavior_bad -gt 0 ]]; then
        log_err "FAILED: $behavior_bad behavior plugin(s) differ or are missing."
    fi
    if [[ $v3_bad -gt 0 || $progress_bad -gt 0 || $behavior_bad -gt 0 ]]; then
        exit 1
    fi
    log_info "OK: all verifier files match."
    log_info "OK: all verifier-progress files match."
    log_info "OK: all behavior plugins match."
    exit 0
fi

# ── 1. Validate inputs ──────────────────────────────────────────────
log_info "Validating paths"
log_info "  Project config: $PROJECT_CONFIG"
log_info "  User config:    $USER_CONFIG"

[[ -f "$PROJECT_CONFIG" ]] || die "project config not found. Run from the repo root."

if [[ ! -d "$USER_CONFIG_DIR" ]]; then
    log_info "  Creating user dir: $USER_CONFIG_DIR"
    if [[ "$DRY_RUN" != true ]]; then
        mkdir -p "$USER_CONFIG_DIR"
    fi
fi

# ── 2. Compare ──────────────────────────────────────────────────────
user_exists=false
config_changed=true
if [[ -f "$USER_CONFIG" ]]; then
    user_exists=true
fi
if [[ "$user_exists" == true ]] && cmp -s "$PROJECT_CONFIG" "$USER_CONFIG"; then
    config_changed=false
    log_info "Config already in sync - no write needed."
fi

if [[ "$user_exists" == false ]]; then
    log_warn "User config does not exist - will create."
elif [[ "$config_changed" == true ]]; then
    log_warn "Difference detected. Project config has changes not present in user config."
    if [[ "$VERBOSE" == true ]]; then
        log_info "  Project size: $(wc -c <"$PROJECT_CONFIG") bytes; User size: $(wc -c <"$USER_CONFIG") bytes"
    fi
fi

# ── 3. Dry run stops here (same point as the .ps1) ──────────────────
if [[ "$DRY_RUN" == true ]]; then
    log_warn "DRY RUN - would copy project -> user. Exiting."
    exit 0
fi

# ── 4. Plugin export gate ───────────────────────────────────────────
# Refuses to distribute a plugin that exports anything but async plugin factories.
# OpenCode calls EVERY function export of a plugin module as a plugin; a helper export
# that returns null makes every hook dispatch fail with "Unexpected server error" (2026-11-21).
# Rules + rationale: scripts/check-plugin-exports.mjs, .opencode/instructions/plugin-authoring.md
# The gate runs BEFORE any write, so a failure really means nothing was synced.
gate_runner=""
for candidate in bun node; do
    if command -v "$candidate" >/dev/null 2>&1; then
        gate_runner="$(command -v "$candidate")"
        break
    fi
done
if [[ -z "$gate_runner" ]]; then
    log_err "FAILED: bun or node is required to run scripts/check-plugin-exports.mjs (plugin export gate)."
    exit 1
fi
log_info "Checking plugin exports (project .opencode/plugins)"
gate_rc=0
gate_out="$("$gate_runner" "$PROJECT_ROOT/scripts/check-plugin-exports.mjs" "$PROJECT_ROOT/.opencode/plugins" 2>&1 </dev/null)" || gate_rc=$?
if [[ -n "$gate_out" ]]; then
    while IFS= read -r line; do
        log_info "  $line"
    done <<<"$gate_out"
fi
if [[ $gate_rc -ne 0 ]]; then
    if [[ "$(basename "$gate_runner")" == "node" ]]; then
        log_err "hint: node cannot import the ESM .js plugins. Install bun (official: curl -fsSL https://bun.sh/install | bash) and re-run."
    fi
    log_err "FAILED: plugin export check found violations. Nothing was synced. Fix them (see .opencode/instructions/plugin-authoring.md)."
    exit 1
fi

# ── 5. Backup (rotation: keep the newest 2 before adding; 3 remain after) ─
if [[ "$user_exists" == true && "$config_changed" == true ]]; then
    prune_backups "$USER_CONFIG_DIR" "opencode.jsonc.bak." "$((KEEP_BACKUP_COUNT - 1))"
    bak="$USER_CONFIG_DIR/opencode.jsonc.bak.$(timestamp_utc)"
    cp "$USER_CONFIG" "$bak"
    log_info "  Backed up to: $bak"
fi

# ── 6. Write ────────────────────────────────────────────────────────
if [[ "$config_changed" == true ]]; then
    cp "$PROJECT_CONFIG" "$USER_CONFIG"
    log_info "Synced global config from project source-of-truth."
fi

# Sync instruction files. opencode.jsonc resolves relative instruction paths
# against the global config dir, so .opencode/instructions/*.md must exist there
# or the config entries load nothing (silent failure).
PROJECT_INSTRUCTIONS="$PROJECT_ROOT/.opencode/instructions"
USER_INSTRUCTIONS="$USER_CONFIG_DIR/.opencode/instructions"
if [[ -d "$PROJECT_INSTRUCTIONS" ]]; then
    mkdir -p "$USER_INSTRUCTIONS"
    copied=0
    shopt -s nullglob
    for file in "$PROJECT_INSTRUCTIONS"/*.md; do
        [[ -f "$file" ]] || continue
        cp "$file" "$USER_INSTRUCTIONS/$(basename "$file")"
        copied=$((copied + 1))
    done
    shopt -u nullglob
    log_info "  Synced $copied instruction file(s) -> $USER_INSTRUCTIONS"
fi

# Sync enforcement plugins -> ~/.config/opencode/plugins/
# OpenCode auto-loads <configDir>/{plugin,plugins}/*.{ts,js}, so a copy in the global
# plugins/ dir enforces the plugin in EVERY project on this PC. The opencode.jsonc entry
# is project-relative (.opencode/plugins/...) and only resolves inside this repo.

# Verifier v3: copy the four files only, with a timestamped backup first.
verifier_changed=()
for entry in "${VERIFIER_FILES[@]}"; do
    IFS='|' read -r label src dst <<<"$entry"
    srcp="$PROJECT_ROOT/$src"
    dstp="$USER_CONFIG_DIR/$dst"
    if [[ ! -f "$srcp" ]]; then
        log_warn "verifier source missing: $label"
        continue
    fi
    if same_file "$srcp" "$dstp"; then
        log_info "  SKIP verifier $label (unchanged)"
        continue
    fi
    verifier_changed+=("$entry")
done

if (( ${#verifier_changed[@]} > 0 )); then
    verifier_backup_dir="$VERIFIER_BACKUP_ROOT/$(timestamp_utc)"
    mkdir -p "$verifier_backup_dir"
    for entry in "${verifier_changed[@]}"; do
        IFS='|' read -r label src dst <<<"$entry"
        srcp="$PROJECT_ROOT/$src"
        dstp="$USER_CONFIG_DIR/$dst"
        if [[ -f "$dstp" ]]; then
            cp "$dstp" "$verifier_backup_dir/${label//\//__}"
        fi
        mkdir -p "$(dirname "$dstp")"
        cp "$srcp" "$dstp"
        log_info "  Synced verifier $label -> $dstp"
    done
    log_info "  Verifier backup: $verifier_backup_dir"
else
    log_info "  Verifier files already in sync."
fi

# Companion progress-contract skill. Both verifier agents load it before planning
# or dispatching. Kept OUT of VERIFIER_FILES on purpose (see PROGRESS_FILES).
progress_skill="$PROJECT_ROOT/.opencode/skills/verifier-progress/SKILL.md"
progress_skill_dest="$USER_CONFIG_DIR/skills/verifier-progress/SKILL.md"
if [[ -f "$progress_skill" ]]; then
    mkdir -p "$(dirname "$progress_skill_dest")"
    if same_file "$progress_skill" "$progress_skill_dest"; then
        log_info "  SKIP verifier-progress/SKILL.md (unchanged)"
    else
        cp "$progress_skill" "$progress_skill_dest"
        log_info "  Synced verifier-progress/SKILL.md -> $progress_skill_dest"
    fi
else
    log_warn "companion skill missing: verifier-progress/SKILL.md (agents load it first)"
fi

# Behavior-constraint plugins -> <config-dir>/.opencode/plugins/ (config-relative path).
# The global opencode.jsonc references them as '.opencode/plugins/X.js'; a copy in
# <config-dir>/plugins/ would NOT satisfy that path, so this directory is required.
BEHAVIOR_DIR="$USER_CONFIG_DIR/.opencode/plugins"
mkdir -p "$BEHAVIOR_DIR"
behavior_copied=0
for entry in "${BEHAVIOR_FILES[@]}"; do
    IFS='|' read -r label src dst <<<"$entry"
    srcp="$PROJECT_ROOT/$src"
    dstp="$USER_CONFIG_DIR/$dst"
    if [[ ! -f "$srcp" ]]; then
        log_warn "behavior source missing: $label"
        continue
    fi
    if same_file "$srcp" "$dstp"; then
        log_info "  SKIP behavior $label (unchanged)"
        continue
    fi
    mkdir -p "$(dirname "$dstp")"
    cp "$srcp" "$dstp"
    behavior_copied=$((behavior_copied + 1))
    log_info "  Synced behavior $label -> $dstp"
done
if (( behavior_copied == 0 )); then
    log_info "  Behavior plugins already in sync."
fi

USER_PLUGINS_DIR="$USER_CONFIG_DIR/plugins"
mkdir -p "$USER_PLUGINS_DIR"

# The progress guard blocks vs_start / verifier_loop_begin_dispatch until a todo list
# exists. Entry plugin and its core module must move together (relative import).
for plugin_name in bash-timeout-guard.js fable-method-guard.js verifier-progress-guard.js; do
    project_plugin="$PROJECT_ROOT/.opencode/plugins/$plugin_name"
    if [[ -f "$project_plugin" ]]; then
        cp "$project_plugin" "$USER_PLUGINS_DIR/$plugin_name"
        log_info "  Synced $plugin_name -> $USER_PLUGINS_DIR"
    fi
done
guard_src="$PROJECT_ROOT/.opencode/plugins/verifier-progress-guard-core.mjs"
if [[ -f "$guard_src" ]]; then
    cp "$guard_src" "$USER_PLUGINS_DIR/verifier-progress-guard-core.mjs"
    log_info "  Synced verifier-progress-guard-core.mjs -> $USER_PLUGINS_DIR"
fi

# Parallel-Sisyphus is a directory-backed plugin: the entry and every module must move together.
ps_entry="$PROJECT_ROOT/.opencode/plugins/parallel-sisyphus.js"
ps_dir="$PROJECT_ROOT/.opencode/plugins/parallel-sisyphus"
if [[ -f "$ps_entry" ]]; then
    cp "$ps_entry" "$USER_PLUGINS_DIR/parallel-sisyphus.js"
    log_info "  Synced parallel-sisyphus.js -> $USER_PLUGINS_DIR"
fi
if [[ -d "$ps_dir" ]]; then
    mkdir -p "$USER_PLUGINS_DIR/parallel-sisyphus"
    cp -R "$ps_dir/." "$USER_PLUGINS_DIR/parallel-sisyphus/"
    log_info "  Synced parallel-sisyphus/ -> $USER_PLUGINS_DIR"
fi

# Verifier-Engine is a directory-backed plugin: the entry and every module must move together.
ve_entry="$PROJECT_ROOT/.opencode/plugins/verifier-engine.js"
ve_dir="$PROJECT_ROOT/.opencode/plugins/verifier-engine"
if [[ -f "$ve_entry" ]]; then
    cp "$ve_entry" "$USER_PLUGINS_DIR/verifier-engine.js"
    log_info "  Synced verifier-engine.js -> $USER_PLUGINS_DIR"
fi
if [[ -d "$ve_dir" ]]; then
    mkdir -p "$USER_PLUGINS_DIR/verifier-engine"
    cp -R "$ve_dir/." "$USER_PLUGINS_DIR/verifier-engine/"
    log_info "  Synced verifier-engine/ -> $USER_PLUGINS_DIR"
fi

# The agent definitions that travel with the plugins.
USER_AGENTS_DIR="$USER_CONFIG_DIR/agents"
mkdir -p "$USER_AGENTS_DIR"
for agent_name in Parallel-Sisyphus.md Parallel-Worker.md verifier.md Verifier-Sisyphus.md Verifier-Worker.md; do
    project_agent="$PROJECT_ROOT/.opencode/agents/$agent_name"
    if [[ -f "$project_agent" ]]; then
        target_agent="$USER_AGENTS_DIR/$agent_name"
        if same_file "$project_agent" "$target_agent"; then
            log_info "  SKIP $agent_name (unchanged)"
        else
            cp "$project_agent" "$target_agent"
            log_info "  Synced $agent_name -> $USER_AGENTS_DIR"
        fi
    fi
done

# opencode.jsonc's ste100-sisyphus agent uses `{file:./.opencode/agents/ste100-sisyphus.md}`.
# `{file:...}` resolves against the config file's directory, so the global copy must sit at
# ~/.config/opencode/.opencode/agents/ (the config content is not rewritten, so the diff gate stays stable).
STE100_NAME="ste100-sisyphus.md"
STE100_PROJECT="$PROJECT_ROOT/.opencode/agents/$STE100_NAME"
STE100_TARGET_DIR="$USER_CONFIG_DIR/.opencode/agents"
if [[ -f "$STE100_PROJECT" ]]; then
    mkdir -p "$STE100_TARGET_DIR"
    if same_file "$STE100_PROJECT" "$STE100_TARGET_DIR/$STE100_NAME"; then
        log_info "  SKIP $STE100_NAME (unchanged, .opencode/agents)"
    else
        cp "$STE100_PROJECT" "$STE100_TARGET_DIR/$STE100_NAME"
        log_info "  Synced $STE100_NAME -> $STE100_TARGET_DIR"
    fi
fi

# Sync AGENTS.md -> ~/.config/opencode/AGENTS.md
# opencode.jsonc's instructions array references "AGENTS.md" relatively, so a copy
# must sit in the global config dir for the project rules to apply elsewhere.
project_agents_md="$PROJECT_ROOT/AGENTS.md"
user_agents_md="$USER_CONFIG_DIR/AGENTS.md"
if [[ -f "$project_agents_md" ]]; then
    if same_file "$project_agents_md" "$user_agents_md"; then
        log_info "  AGENTS.md already in sync - no write needed."
    else
        if [[ -f "$user_agents_md" ]]; then
            cp "$user_agents_md" "$user_agents_md.bak.$(timestamp_utc)"
        fi
        cp "$project_agents_md" "$user_agents_md"
        log_info "  Synced AGENTS.md -> $user_agents_md"
    fi
fi

# ── 7. Verify key fields (best-effort; not a full jsonc parse) ──────
log_info "Verifying key fields in synced config"
ok=true
if grep -Fiq 'default_agent' "$USER_CONFIG"; then
    log_info "  default_agent: present"
else
    log_err "  default_agent: MISSING"; ok=false
fi
if grep -Pzqi 'plugin[\s\S]*oh-my-openagent' "$USER_CONFIG"; then
    log_info "  plugin: oh-my-openagent (v4) present"
else
    log_err "  plugin: oh-my-openagent (v4) MISSING"; ok=false
fi
if grep -Fiq 'MiniMax' "$USER_CONFIG"; then
    log_info "  provider: MiniMax present"
else
    log_err "  provider: MiniMax MISSING"; ok=false
fi
if grep -Pzqi 'mcp[\s\S]*playwright' "$USER_CONFIG"; then
    log_info "  mcp.playwright: present"
else
    log_warn "  mcp.playwright: missing (optional)"
fi
if grep -Pzqi 'mcp[\s\S]*markmap' "$USER_CONFIG"; then
    log_info "  mcp.markmap: present"
else
    log_warn "  mcp.markmap: missing (optional)"
fi

# Derive the instruction check from the project config's instructions[] so the
# list can never drift from the actual config. Output: "__NOPARSE__" or one
# missing relative path per line.
instr_result="$(python3 -I -c '
import os, re, sys
text = open(sys.argv[1], encoding="utf-8").read()
m = re.search(r"\"instructions\"\s*:\s*\[([\s\S]*?)\]", text)
if not m:
    print("__NOPARSE__")
    sys.exit(0)
for rel in re.findall(r"\"([^\"]+)\"", m.group(1)):
    if rel == "AGENTS.md":
        continue
    if not os.path.exists(os.path.join(sys.argv[2], rel)):
        print(rel)
' "$PROJECT_CONFIG" "$USER_CONFIG_DIR" 2>&1 </dev/null)"

if [[ "$instr_result" == "__NOPARSE__" ]]; then
    log_err "  instructions: could not parse instructions[] from project config"
    ok=false
else
    missing_instructions=()
    while IFS= read -r rel; do
        [[ -n "$rel" ]] && missing_instructions+=("$rel")
    done <<<"$instr_result"
    if (( ${#missing_instructions[@]} == 0 )); then
        log_info "  instructions: every referenced file present"
    else
        log_warn "  instructions: MISSING -> $(IFS=', '; echo "${missing_instructions[*]}")"
    fi
fi

if [[ -f "$user_agents_md" ]]; then
    if grep -Fiq 'superpowers' "$user_agents_md"; then
        log_info "  AGENTS.md: superpowers rule present"
    else
        log_warn "  AGENTS.md: superpowers rule MISSING"
    fi
else
    log_warn "  AGENTS.md: MISSING in global config dir"
fi

if [[ "$ok" != true ]]; then
    log_warn "synced config is missing key fields. Check project opencode.jsonc."
    exit 1
fi

log_info "Done. Restart OpenCode TUI to pick up the new config."
exit 0
