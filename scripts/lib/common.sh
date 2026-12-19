#!/usr/bin/env bash
# scripts/lib/common.sh — shared helpers for the Linux/Ubuntu ports of scripts/*.ps1.
#
# Usage (from a script in scripts/):
#   SCRIPT_TAG="install-foo"
#   source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"
#
# Do NOT execute this file directly. It sets no `set -e` of its own; the
# caller owns shell options.

# ── paths ───────────────────────────────────────────────────────────
COMMON_SCRIPTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
REPO_ROOT="${REPO_ROOT:-$(cd "$COMMON_SCRIPTS_DIR/.." && pwd)}"

# OpenCode global config dir. Same path on Linux, macOS and Windows (~/.config/opencode).
opencode_config_dir() {
    printf '%s\n' "${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
}

# ── flags (callers set these from their own arg parsing) ────────────
: "${DRY_RUN:=false}"
: "${VERBOSE:=false}"
: "${SCRIPT_TAG:=$(basename "${0:-common}" .sh)}"

# ── logging ─────────────────────────────────────────────────────────
log_info() { printf '[%s] %s\n' "$SCRIPT_TAG" "$*"; }
log_verbose() { if [[ "$VERBOSE" == true ]]; then printf '[%s] %s\n' "$SCRIPT_TAG" "$*"; fi; }
log_warn() { printf '[%s] WARN: %s\n' "$SCRIPT_TAG" "$*" >&2; }
log_err() { printf '[%s] ERROR: %s\n' "$SCRIPT_TAG" "$*" >&2; }
die() { log_err "$*"; exit 1; }

# ── command execution ───────────────────────────────────────────────
# run <cmd> [args...] — prints the command; executes it unless DRY_RUN=true.
run() {
    if [[ "$DRY_RUN" == true ]]; then
        printf '[%s] DRY-RUN: %s\n' "$SCRIPT_TAG" "$*"
        return 0
    fi
    log_verbose "exec: $*"
    "$@"
}

# require_cmd <name> [install hint]
require_cmd() {
    local name="$1" hint="${2:-}"
    if ! command -v "$name" >/dev/null 2>&1; then
        if [[ -n "$hint" ]]; then
            die "'$name' not found. $hint"
        fi
        die "'$name' not found."
    fi
}

# ── versions ────────────────────────────────────────────────────────
# version_gte <actual> <required> — true when actual >= required (semver-ish, sort -V).
version_gte() {
    [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]
}

# first_semver <text> — extracts the first X.Y.Z from arbitrary text (e.g. `opencode --version`).
first_semver() {
    printf '%s\n' "$1" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1
}

# ── OS ──────────────────────────────────────────────────────────────
# os_kind → linux | macos | other
os_kind() {
    case "$(uname -s)" in
        Linux) echo linux ;;
        Darwin) echo macos ;;
        *) echo other ;;
    esac
}

# ── files ───────────────────────────────────────────────────────────
# backup_file <path> — copies to <path>.bak.<timestamp> if it exists. No-op otherwise.
backup_file() {
    local path="$1"
    if [[ -e "$path" ]]; then
        local stamp bak
        stamp="$(date +%Y%m%d-%H%M%S)"
        bak="$path.bak.$stamp"
        run cp -p "$path" "$bak"
        log_verbose "backup: $path -> $bak"
    fi
}

# ensure_symlink <target> <link> — idempotent replacement of a Windows "junction".
# Refuses to replace a real directory (only a symlink or missing path is replaced).
ensure_symlink() {
    local target="$1" link="$2"
    if [[ -d "$link" && ! -L "$link" ]]; then
        die "refusing to replace real directory with symlink: $link"
    fi
    run mkdir -p "$(dirname "$link")"
    run ln -sfn "$target" "$link"
}

# ── strings ─────────────────────────────────────────────────────────
strip_ansi() { sed 's/\x1b\[[0-9;]*[A-Za-z]//g'; }
