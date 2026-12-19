#!/usr/bin/env bash
# scripts/install-tokensave.sh
# tokensave MCP server binary installer (Linux/macOS bash port of scripts/install-tokensave.ps1)
#
# Installs the prebuilt release archive (checked against SHA256SUMS) into
# ~/.local/bin and verifies that "tokensave --version" answers. Idempotent: when
# the pinned version is already installed the download is skipped.
#
# It does NOT run "tokensave install": opencode.jsonc is the source of truth for
# the MCP entry (mcp.tokensave -> ["tokensave", "serve"]), and tokensave's own
# installer would rewrite the agent config and append an instructions entry.
#
# The npm package named "tokensave" is an unrelated project. Do not use it.

set -euo pipefail

SCRIPT_TAG="tokensave"
REPO="tokensave-dev/tokensave-cli"
VERSION="7.17.3"          # newest release that still ships a Windows asset; keep macOS/Linux on the same pin
INSTALL_DIR="${TOKENSAVE_INSTALL_DIR:-$HOME/.local/bin}"
PROFILE_FILE="$HOME/.profile"
BLOCK_BEGIN="# >>> tokensave (managed by scripts/install-tokensave.sh) >>>"
BLOCK_END="# <<< tokensave <<<"
DRY_RUN=false
VERBOSE=false

log() { printf '[%s] %s\n' "$SCRIPT_TAG" "$*"; }
warn() { printf '[%s] WARN: %s\n' "$SCRIPT_TAG" "$*" >&2; }
die() { printf '[%s] ERROR: %s\n' "$SCRIPT_TAG" "$*" >&2; exit 1; }
run() {
    if $VERBOSE; then printf '+ %s\n' "$*" >&2; fi
    "$@"
}

usage() {
    cat <<'EOF'
Usage: scripts/install-tokensave.sh [--version X.Y.Z] [--dry-run] [--verbose] [-h|--help]

  --version X.Y.Z   Release version to pin (default 7.17.3)
  --dry-run         Print the plan and exit without writing anything
  --verbose         Verbose output
  -h, --help        Show this help
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --version) [ "$#" -ge 2 ] || die "--version needs a value"; VERSION="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --verbose) VERBOSE=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done

case "$(uname -s)" in
    Linux)  OS="linux" ;;
    Darwin) OS="macos" ;;
    *) die "unsupported OS: $(uname -s) (Windows uses scripts/install-tokensave.ps1)" ;;
esac

case "$(uname -m)" in
    x86_64|amd64)  ARCH="x86_64" ;;
    arm64|aarch64) ARCH="aarch64" ;;
    *) die "unsupported architecture: $(uname -m)" ;;
esac

ASSET="tokensave-v${VERSION}-${ARCH}-${OS}.tar.gz"
BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"
EXE="$INSTALL_DIR/tokensave"

log "repo:        $REPO"
log "version:     $VERSION"
log "asset:       $ASSET"
log "install dir: $INSTALL_DIR"

installed_version() {
    if [ -x "$EXE" ]; then
        "$EXE" --version 2>/dev/null | sed -n -E 's/([0-9]+\.[0-9]+\.[0-9]+).*/\1/p' | head -n1
    fi
}

if [ "$(installed_version)" = "$VERSION" ]; then
    log "tokensave $VERSION already installed - verifying only"
    "$EXE" --version
    exit 0
fi

if $DRY_RUN; then
    log "DRY RUN - would download $BASE_URL/$ASSET"
    log "DRY RUN - would verify SHA256 against $BASE_URL/SHA256SUMS"
    log "DRY RUN - would extract to $INSTALL_DIR and add it to PATH via $PROFILE_FILE"
    exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

log "downloading SHA256SUMS"
run curl -fsSL --retry 3 --connect-timeout 30 -o "$TMP_DIR/SHA256SUMS" "$BASE_URL/SHA256SUMS"

EXPECTED="$(awk -v name="$ASSET" '$2 == name { print tolower($1); exit }' "$TMP_DIR/SHA256SUMS")"
[ -n "$EXPECTED" ] || die "SHA256SUMS has no entry for $ASSET. The release may not ship this architecture."

log "downloading $ASSET"
run curl -fsSL --retry 3 --connect-timeout 30 -o "$TMP_DIR/$ASSET" "$BASE_URL/$ASSET"

if command -v sha256sum >/dev/null 2>&1; then
    ACTUAL="$(sha256sum "$TMP_DIR/$ASSET" | awk '{ print tolower($1) }')"
elif command -v shasum >/dev/null 2>&1; then
    ACTUAL="$(shasum -a 256 "$TMP_DIR/$ASSET" | awk '{ print tolower($1) }')"
else
    die "neither sha256sum nor shasum is available; refusing to install an unverified binary"
fi

[ "$ACTUAL" = "$EXPECTED" ] || die "SHA256 mismatch for $ASSET. expected=$EXPECTED actual=$ACTUAL. Nothing was installed."
log "SHA256 verified: $ACTUAL"

run mkdir -p "$TMP_DIR/extract" "$INSTALL_DIR"
run tar -xzf "$TMP_DIR/$ASSET" -C "$TMP_DIR/extract"
BIN="$(find "$TMP_DIR/extract" -type f -name tokensave -print -quit)"
[ -n "$BIN" ] || die "archive did not contain a 'tokensave' executable"
run install -m 0755 "$BIN" "$EXE"
log "installed -> $EXE"

case ":$PATH:" in
    *":$INSTALL_DIR:"*) log "PATH already contains $INSTALL_DIR" ;;
    *)
        if ! grep -qF "$BLOCK_BEGIN" "$PROFILE_FILE" 2>/dev/null; then
            {
                printf '\n%s\n' "$BLOCK_BEGIN"
                printf 'export PATH="%s:$PATH"\n' "$INSTALL_DIR"
                printf '%s\n' "$BLOCK_END"
            } >> "$PROFILE_FILE"
            log "added $INSTALL_DIR to PATH via $PROFILE_FILE (open a new shell)"
        else
            log "$PROFILE_FILE already has the tokensave PATH block"
        fi
        ;;
esac

"$EXE" --version
log "MCP entry: opencode.jsonc mcp.tokensave -> [\"tokensave\", \"serve\"]"
log "Index on demand: cd <project>; tokensave init   (auto_init also covers git repos on first serve)"
