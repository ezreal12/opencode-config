#!/usr/bin/env bash
# scripts/sync-omo-user.sh
# shellcheck disable=SC2034  # SCRIPT_TAG/DRY_RUN/VERBOSE are read by lib/common.sh; PROGRESS_FILES is read via nameref
# ────────────────────────────────────────────────────────────────────
# Sync user `~/.omo/omo.jsonc` from project `.omo/omo.jsonc` (source-of-truth).
# Linux/Ubuntu port of scripts/sync-omo-user.ps1.
#
# Why this exists: see scripts/sync-omo-user.ps1 header for full rationale.
# TL;DR: the omO installer writes the user config with ULTIMATE_FALLBACK
# (opencode/gpt-5-nano) when run without proper subscription flags. The project
# layer overrides this only inside the repo. Outside the repo the user layer
# wins and any agent crashes with
#   `ProviderModelNotFoundError: Model not found: opencode/gpt-5-nano`.
#
# Idempotent. Backs up the existing user config to `~/.omo/omo.jsonc.bak.<timestamp>`
# before overwriting. Keeps the 3 newest backups (older ones are pruned before a
# new backup is added, as in the .ps1).
#
# Usage:
#   ./scripts/sync-omo-user.sh             # sync + verify
#   ./scripts/sync-omo-user.sh --dry-run   # show what would happen, do not write
#   ./scripts/sync-omo-user.sh --verbose

set -euo pipefail

SCRIPT_TAG="sync-omo-user"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

KEEP_BACKUP_COUNT=3

usage() {
    cat <<'EOF'
Usage: scripts/sync-omo-user.sh [options]

Sync ~/.omo/omo.jsonc from the project .omo/omo.jsonc, then run
`bunx oh-my-openagent doctor --status` to check for leftover gpt-5-nano pins.

Options:
  --dry-run   show what would change, write nothing
  --verbose   extra logging
  -h, --help  show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
    shift
done

PROJECT_CONFIG="$REPO_ROOT/.omo/omo.jsonc"
USER_DIR="$HOME/.omo"
USER_CONFIG="$USER_DIR/omo.jsonc"

# ── 1. Validate ─────────────────────────────────────────────────────
log_info "Validating paths"
log_info "  Project config: $PROJECT_CONFIG"
log_info "  User config:    $USER_CONFIG"

[[ -f "$PROJECT_CONFIG" ]] || die "project config not found. Run from the repo root."

if [[ ! -d "$USER_DIR" ]]; then
    log_info "  Creating user dir: $USER_DIR"
    if [[ "$DRY_RUN" != true ]]; then
        mkdir -p "$USER_DIR"
    fi
fi

# ── 2. Compare ──────────────────────────────────────────────────────
user_exists=false
if [[ -f "$USER_CONFIG" ]]; then
    user_exists=true
fi

if [[ "$user_exists" == true ]] && cmp -s "$PROJECT_CONFIG" "$USER_CONFIG"; then
    log_info "Already in sync - no change needed."
    exit 0
fi

if [[ "$user_exists" == true ]]; then
    log_warn "Difference detected. Project config has changes not present in user config."
    if [[ "$VERBOSE" == true ]]; then
        log_info "  Project size: $(wc -c <"$PROJECT_CONFIG") bytes; User size: $(wc -c <"$USER_CONFIG") bytes"
    fi
else
    log_warn "User config does not exist - will create."
fi

# ── 3. Backup (rotation: keep the newest 2 before adding; 3 remain after) ─
if [[ "$user_exists" == true && "$DRY_RUN" != true ]]; then
    shopt -s nullglob
    backups=("$USER_DIR"/omo.jsonc.bak.*)
    shopt -u nullglob
    if (( ${#backups[@]} > KEEP_BACKUP_COUNT - 1 )); then
        while IFS= read -r old; do
            [[ -n "$old" ]] || continue
            rm -f -- "$old"
            log_verbose "  Pruned old backup: $(basename "$old")"
        done < <(printf '%s\n' "${backups[@]}" | sort -r | tail -n +"$KEEP_BACKUP_COUNT")
    fi
    ts="$(date -u +%Y-%m-%dT%H-%M-%S-%3NZ)"
    bak="$USER_DIR/omo.jsonc.bak.$ts"
    cp "$USER_CONFIG" "$bak"
    log_info "  Backed up to: $bak"
fi

# ── 4. Write ────────────────────────────────────────────────────────
if [[ "$DRY_RUN" == true ]]; then
    log_warn "DRY RUN - would copy project -> user. Exiting."
    exit 0
fi

cp "$PROJECT_CONFIG" "$USER_CONFIG"
log_info "Synced user config from project source-of-truth."

# ── 5. Verify ───────────────────────────────────────────────────────
# `</dev/null` stops bunx/npx from waiting on an install prompt. `timeout` bounds
# a first-time package download. The exit code is checked on its own (not through
# a pipe) so a failing doctor is never reported as a clean pass.
log_info "Verifying with 'bunx oh-my-openagent doctor --status'"
if ! command -v bunx >/dev/null 2>&1; then
    log_warn "  doctor not runnable (bunx/bun issue) - sync written but unverified."
    log_warn "  Manual verify: bunx oh-my-openagent doctor --status"
else
    doctor_rc=0
    doctor_out="$(timeout 300 bunx oh-my-openagent doctor --status </dev/null 2>&1)" || doctor_rc=$?
    if [[ $doctor_rc -ne 0 ]]; then
        log_warn "  doctor not runnable (bunx/bun issue, exit $doctor_rc) - sync written but unverified."
        log_warn "  Manual verify: bunx oh-my-openagent doctor --status"
    elif grep -Fq 'opencode/gpt-5-nano' <<<"$doctor_out"; then
        log_warn "  doctor still reports opencode/gpt-5-nano. Investigate manually."
    else
        log_info "  No hardcoded agent/category model pins in user config."
    fi
fi

log_info "Done. Restart OpenCode TUI to pick up the new config."
