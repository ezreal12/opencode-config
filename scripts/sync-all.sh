#!/usr/bin/env bash
# scripts/sync-all.sh
# shellcheck disable=SC2034  # SCRIPT_TAG/DRY_RUN/VERBOSE are read by lib/common.sh; PROGRESS_FILES is read via nameref
# ────────────────────────────────────────────────────────────────────
# One-shot wrapper: sync BOTH global configs from the project source-of-truth.
# Linux/Ubuntu port of scripts/sync-all.ps1.
#
#   1. `~/.config/opencode/opencode.jsonc`  <-  project `opencode.jsonc`
#   2. `~/.omo/omo.jsonc`                   <-  project `.omo/omo.jsonc`
#
# Use this whenever the project config changes (new MCP, default_agent swap,
# omO override block addition, etc.) and you want those changes to apply
# in OTHER working directories too, not just inside this repo.
#
# Idempotent: safe to run multiple times. Backs up existing files with
# timestamped .bak.<ts> before overwriting.
#
# Usage:
#   ./scripts/sync-all.sh             # sync both + verify
#   ./scripts/sync-all.sh --dry-run   # show what would happen, no writes
#   ./scripts/sync-all.sh --verbose

set -euo pipefail

SCRIPT_TAG="sync-all"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

usage() {
    cat <<'EOF'
Usage: scripts/sync-all.sh [options]

Runs scripts/sync-global-config.sh, then scripts/sync-omo-user.sh.

Options:
  --dry-run   pass --dry-run to both (no writes)
  --verbose   pass --verbose to both
  -h, --help  show this help
EOF
}

forward_args=()
while [[ $# -gt 0 ]]; do
    case "$1" in
        --dry-run) DRY_RUN=true; forward_args+=(--dry-run) ;;
        --verbose) VERBOSE=true; forward_args+=(--verbose) ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
    shift
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo ""
echo "========================================"
echo "  opencode-config global sync (one-shot)"
echo "========================================"
echo ""

# 1) opencode.jsonc -> ~/.config/opencode/opencode.jsonc
echo "[1/2] Syncing opencode.jsonc"
rc=0
bash "$SCRIPT_DIR/sync-global-config.sh" "${forward_args[@]}" || rc=$?
if [[ $rc -ne 0 ]]; then
    log_err "opencode.jsonc sync FAILED (exit $rc)"
    exit "$rc"
fi

echo ""

# 2) .omo/omo.jsonc -> ~/.omo/omo.jsonc
echo "[2/2] Syncing .omo/omo.jsonc"
rc=0
bash "$SCRIPT_DIR/sync-omo-user.sh" "${forward_args[@]}" || rc=$?
if [[ $rc -ne 0 ]]; then
    log_err ".omo/omo.jsonc sync FAILED (exit $rc)"
    exit "$rc"
fi

echo ""
echo "========================================"
echo "  All global configs in sync"
echo "  Restart OpenCode TUI to apply."
echo "========================================"
