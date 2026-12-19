#!/usr/bin/env bash
# scripts/enable-opencode-localdumps.sh
# shellcheck disable=SC2034  # SCRIPT_TAG/DRY_RUN/VERBOSE are read by lib/common.sh; PROGRESS_FILES is read via nameref
# ────────────────────────────────────────────────────────────────────
# Linux/Ubuntu port of scripts/enable-opencode-localdumps.ps1 (Windows Error
# Reporting LocalDumps for opencode.exe).
#
# There is no per-user Linux equivalent of the HKCU WER LocalDumps key. Core
# dump routing is either system-wide (kernel.core_pattern, root only) or
# per-process (ulimit -c, the soft RLIMIT_CORE). This script therefore:
#   - reports the current core dump state (read-only),
#   - creates the dump folder (the .ps1 did this too; skipped with --dry-run),
#   - prints the exact manual commands to enable dumps. It never runs sudo and
#     never edits sysctl, shell rc files or /etc.
#
# Not ported: --dump-type (Linux core dumps are always full) and --dump-count
# (kernel.core_pattern has no keep-count). Passing either one is an error.
#
# Mapping of the .ps1 parameters:
#   -DumpFolder  -> --dump-folder DIR   (default: ${XDG_DATA_HOME:-~/.local/share}/opencode-crashdumps)
#   -Remove      -> --remove            (nothing is written by this script, so nothing is removed)
#   -DryRun      -> --dry-run
#   -VerboseOutput -> --verbose

set -euo pipefail

SCRIPT_TAG="enable-opencode-localdumps"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

DUMP_FOLDER="${XDG_DATA_HOME:-$HOME/.local/share}/opencode-crashdumps"
REMOVE=false

usage() {
    cat <<'EOF'
Usage: scripts/enable-opencode-localdumps.sh [options]

Report the Linux core dump state for opencode and print the manual steps to
enable dumps. Makes no system changes (no sudo, no sysctl, no rc-file edits).

Options:
  --dump-folder DIR   dump folder to create and suggest (default: ~/.local/share/opencode-crashdumps)
  --remove            nothing to remove on Linux; prints the revert steps
  --dry-run           do not create the dump folder
  --verbose           extra logging
  -h, --help          show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --dump-folder)
            [[ $# -ge 2 ]] || die "--dump-folder needs a value"
            DUMP_FOLDER="$2"
            shift
            ;;
        --remove) REMOVE=true ;;
        --dry-run) DRY_RUN=true ;;
        --verbose) VERBOSE=true ;;
        --dump-type|--dump-count)
            die "$1 has no Linux equivalent (Linux core dumps are always full; kernel.core_pattern has no keep-count)."
            ;;
        -h|--help) usage; exit 0 ;;
        *) log_err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
    shift
done

core_pattern="$(cat /proc/sys/kernel/core_pattern 2>/dev/null || echo unknown)"
core_soft="$(ulimit -c)"
core_hard="$(ulimit -Hc)"

log_info "opencode local crash dumps (Linux, per-user view)"
log_info "  exe          opencode"
log_info "  dump folder  $DUMP_FOLDER"
log_info "  core_pattern $core_pattern"
log_info "  ulimit -c    soft=$core_soft hard=$core_hard (this shell only)"
echo ""

if [[ "$REMOVE" == true ]]; then
    log_info "Nothing to remove: this script writes no persistent setting on Linux."
    log_info "If you enabled dumps manually, revert those steps yourself:"
    log_info "  sudo rm -f /etc/sysctl.d/60-opencode-core.conf && sudo sysctl --system   (only if you created it)"
    log_info "  remove any 'ulimit -c unlimited' line you added to ~/.bashrc"
    exit 0
fi

if [[ -d "$DUMP_FOLDER" ]]; then
    log_info "dump folder already exists: $DUMP_FOLDER"
elif [[ "$DRY_RUN" == true ]]; then
    log_info "[dry-run] would create dump folder: $DUMP_FOLDER"
else
    run mkdir -p "$DUMP_FOLDER"
    log_info "created dump folder $DUMP_FOLDER"
fi

echo ""
log_info "--- state ---"
if [[ "$core_pattern" == \|* ]]; then
    log_warn "core_pattern pipes to a handler ($core_pattern). Changing it replaces that handler."
fi
if [[ "$core_soft" == "0" ]]; then
    log_info "  core dumps are OFF for new shells (ulimit -c 0)."
else
    log_info "  core dumps allowed in this shell (ulimit -c $core_soft)."
fi

echo ""
log_info "--- manual steps (NOT run by this script) ---"
log_info "1. Per shell, lets opencode dump when started from this shell:"
log_info "     ulimit -c unlimited"
log_info "   To persist, add that line to ~/.bashrc yourself."
log_info "2. System-wide file location (requires root; sets where core files go):"
log_info "     sudo sysctl -w kernel.core_pattern='$DUMP_FOLDER/core.%e.%p.%t'"
log_info "   Persist across reboots:"
log_info "     echo 'kernel.core_pattern=$DUMP_FOLDER/core.%e.%p.%t' | sudo tee /etc/sysctl.d/60-opencode-core.conf"
log_info "     sudo sysctl --system"
log_info "3. The kernel does not create the folder; it already exists (created above unless --dry-run)."
echo ""
log_info "--- scope ---"
log_info "  Linux core dumps are per process and are written by the kernel as the crashing user."
log_info "  The ulimit step applies only to processes started from that shell."
log_info "  core_pattern applies machine-wide and only to processes started after the change."
log_info "  Revert with --remove for the steps to undo."
exit 0
