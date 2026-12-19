#!/usr/bin/env bash
# scripts/install-mdbook.sh
# mdBook CLI binary installer (Linux/macOS bash port of scripts/install-mdbook.ps1)
#
# Downloads the pinned prebuilt release archive, verifies its SHA256 against the
# hash pinned below, installs it to ~/.local/bin/mdbook and adds that directory
# to PATH via ~/.profile. Idempotent: when the pinned version already answers
# "mdbook --version" the download is skipped.
#
# mdBook releases ship no checksum file, so the asset hashes are pinned here.

set -euo pipefail

SCRIPT_TAG="mdbook"
REPO="rust-lang/mdBook"
VERSION="0.5.4"            # latest release, checked 2026-12-19
INSTALL_DIR="${MDBOOK_INSTALL_DIR:-$HOME/.local/bin}"
PROFILE_FILE="$HOME/.profile"
BLOCK_BEGIN="# >>> mdbook (managed by scripts/install-mdbook.sh) >>>"
BLOCK_END="# <<< mdbook <<<"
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
Usage: scripts/install-mdbook.sh [--version X.Y.Z] [--dry-run] [--verbose] [-h|--help]

  --version X.Y.Z   Release version to pin (default 0.5.4)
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
    *) die "unsupported OS: $(uname -s) (Windows uses scripts/install-mdbook.ps1)" ;;
esac

case "$(uname -m)" in
    x86_64|amd64)  ARCH="x86_64" ;;
    arm64|aarch64) ARCH="aarch64" ;;
    *) die "unsupported architecture: $(uname -m)" ;;
esac

# Upstream release asset names (checked against the v0.5.4 release on 2026-12-19).
# Linux x86_64 uses the glibc build; Linux aarch64 only ships a musl build.
case "$OS/$ARCH" in
    linux/x86_64)  ASSET="mdbook-v${VERSION}-x86_64-unknown-linux-gnu.tar.gz" ;;
    linux/aarch64) ASSET="mdbook-v${VERSION}-aarch64-unknown-linux-musl.tar.gz" ;;
    macos/x86_64)  ASSET="mdbook-v${VERSION}-x86_64-apple-darwin.tar.gz" ;;
    macos/aarch64) ASSET="mdbook-v${VERSION}-aarch64-apple-darwin.tar.gz" ;;
esac

pinned_sha() {
    case "$VERSION/$ASSET" in
        0.5.4/mdbook-v0.5.4-x86_64-unknown-linux-gnu.tar.gz)  echo "3f28de05dafca9d0f2eab99c662116b0e37b89b1d96a08f8f430b9eeae958cd7" ;;
        0.5.4/mdbook-v0.5.4-aarch64-unknown-linux-musl.tar.gz) echo "753e5c5c363ee8a56972344dcf91466f005a51db84a7aeffe427ae3ef83d6d44" ;;
        0.5.4/mdbook-v0.5.4-x86_64-apple-darwin.tar.gz)        echo "a47d7bf0d5d670cff9ee6cce95537cbeb62dc10704d9e7131ffbd13e2b59a5de" ;;
        0.5.4/mdbook-v0.5.4-aarch64-apple-darwin.tar.gz)       echo "03e8a6d8b13a2971e0b3280affd03b388373c1485e26f73407c3a76b0b1838df" ;;
        *) return 1 ;;
    esac
}

BASE_URL="https://github.com/${REPO}/releases/download/v${VERSION}"
EXE="$INSTALL_DIR/mdbook"

log "repo:        $REPO"
log "version:     $VERSION"
log "asset:       $ASSET"
log "install dir: $INSTALL_DIR"

EXPECTED="$(pinned_sha || true)"
[ -n "$EXPECTED" ] || die "no pinned SHA256 for $ASSET at version $VERSION; add it to pinned_sha in this script before installing"

installed_version() {
    if [ -x "$EXE" ]; then
        "$EXE" --version 2>/dev/null | sed -n -E 's/.*v?([0-9]+\.[0-9]+\.[0-9]+).*/\1/p' | head -n1
    fi
}

if [ "$(installed_version)" = "$VERSION" ]; then
    log "mdbook $VERSION already installed - verifying only"
    "$EXE" --version
    exit 0
fi

if $DRY_RUN; then
    log "DRY RUN - would download $BASE_URL/$ASSET"
    log "DRY RUN - would verify SHA256 $EXPECTED"
    log "DRY RUN - would extract to $INSTALL_DIR and add it to PATH via $PROFILE_FILE"
    exit 0
fi

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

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
BIN="$(find "$TMP_DIR/extract" -type f -name mdbook -print -quit)"
[ -n "$BIN" ] || die "archive did not contain an 'mdbook' executable"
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
            log "$PROFILE_FILE already has the mdbook PATH block"
        fi
        ;;
esac

"$EXE" --version
log "Build a book: cd <book-dir>; mdbook init; mdbook serve --open   (output: book/)"
