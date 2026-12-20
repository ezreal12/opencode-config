#!/usr/bin/env bash
# scripts/install-opendeepwiki-agent.sh
# Keyless OpenDeepWiki agent fork installer (Linux/macOS bash port of
# scripts/install-opendeepwiki-agent.ps1).
#
# Clones ezreal12/opendeepwiki-agent at a pinned commit into
# ~/.opendeepwiki-agent, publishes the .NET 10 backend into
# ~/.opendeepwiki-agent/publish, writes the keyless launcher
# ~/.opendeepwiki-agent/data/run-opendeepwiki-agent.sh, and starts the service
# on http://127.0.0.1:5265. No OpenDeepWiki LLM API key is required.

set -euo pipefail

SCRIPT_TAG="opendeepwiki-agent"
REPO_URL="https://github.com/ezreal12/opendeepwiki-agent.git"
REF="54e956c889e22da773cf971db3f20852fc978fd2"
INSTALL_DIR="${OPENDEEPWIKI_AGENT_INSTALL_DIR:-$HOME/.opendeepwiki-agent}"
DRY_RUN=false
SKIP_BUILD=false
FORCE_BUILD=false
NO_START=false
VERBOSE=false
PORT=5265

log() { printf '[%s] %s\n' "$SCRIPT_TAG" "$*"; }
warn() { printf '[%s] WARN: %s\n' "$SCRIPT_TAG" "$*" >&2; }
die() { printf '[%s] ERROR: %s\n' "$SCRIPT_TAG" "$*" >&2; exit 1; }
run() {
    if $VERBOSE; then printf '+ %s\n' "$*" >&2; fi
    "$@"
}

usage() {
    cat <<'EOF'
Usage: scripts/install-opendeepwiki-agent.sh [options]

  --ref REF         Commit SHA, tag or branch to install
                    (default 54e956c889e22da773cf971db3f20852fc978fd2)
  --dir DIR         Install directory (default ~/.opendeepwiki-agent)
  --dry-run         Print the plan and exit without writing anything
  --skip-build      Do not run dotnet publish (publish output must exist)
  --force-build     Run dotnet publish even when the marker matches HEAD
  --no-start        Do not start the service after installation
  --verbose         Verbose output
  -h, --help        Show this help
EOF
}

while [ "$#" -gt 0 ]; do
    case "$1" in
        --ref) [ "$#" -ge 2 ] || die "--ref needs a value"; REF="$2"; shift 2 ;;
        --dir) [ "$#" -ge 2 ] || die "--dir needs a value"; INSTALL_DIR="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --skip-build) SKIP_BUILD=true; shift ;;
        --force-build) FORCE_BUILD=true; shift ;;
        --no-start) NO_START=true; shift ;;
        --verbose) VERBOSE=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done

command -v git >/dev/null 2>&1 || die "git is not installed or not on PATH"
command -v dotnet >/dev/null 2>&1 || die "dotnet is not installed or not on PATH (.NET 10 SDK is required)"

DOTNET_VERSION="$(dotnet --version 2>/dev/null | head -n 1 | tr -d '\r')"
case "$DOTNET_VERSION" in
    10.*) ;;
    *) die "dotnet 10.x is required but found '${DOTNET_VERSION:-none}'" ;;
esac

PUBLISH_DIR="$INSTALL_DIR/publish"
DATA_DIR="$INSTALL_DIR/data"
PUBLISH_DLL="$PUBLISH_DIR/OpenDeepWiki.dll"
MARKER="$DATA_DIR/install.json"
LAUNCHER="$DATA_DIR/run-opendeepwiki-agent.sh"
BASE_URL="http://127.0.0.1:$PORT"

log "repo:        $REPO_URL"
log "ref:         $REF"
log "install dir: $INSTALL_DIR"
log "publish dir: $PUBLISH_DIR"
log "dotnet:      $DOTNET_VERSION"

if $DRY_RUN; then
    log "DRY RUN - would clone or update $REPO_URL at $REF into $INSTALL_DIR"
    log "DRY RUN - would run dotnet publish src/OpenDeepWiki/OpenDeepWiki.csproj -c Release -o $PUBLISH_DIR"
    log "DRY RUN - would write $LAUNCHER"
    if $NO_START; then
        log "DRY RUN - would not start the service (--no-start)"
    else
        log "DRY RUN - would start the service and wait for $BASE_URL/health"
    fi
    exit 0
fi

# --- 1. Clone or update the fork at the requested ref -----------------------
if [ -d "$INSTALL_DIR/.git" ]; then
    log "using existing clone: $INSTALL_DIR"
    ORIGIN_URL="$(git -C "$INSTALL_DIR" remote get-url origin 2>/dev/null || true)"
    case "$ORIGIN_URL" in
        *opendeepwiki-agent*) ;;
        *) die "existing clone origin is not opendeepwiki-agent: $ORIGIN_URL" ;;
    esac
    DIRTY="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>/dev/null || true)"
    [ -z "$DIRTY" ] || die "working tree has uncommitted tracked changes: $INSTALL_DIR. Clean it and retry."
    git -C "$INSTALL_DIR" fetch --tags --prune origin || die "git fetch failed. For the private repo run 'gh auth login' or configure git credentials."
else
    if [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
        die "InstallDir exists but is not a git clone: $INSTALL_DIR"
    fi
    log "cloning $REPO_URL (depth 1) ..."
    git clone --depth 1 "$REPO_URL" "$INSTALL_DIR" || die "git clone failed. For the private repo run 'gh auth login' or configure git credentials."
    git clone "$REPO_URL" "$INSTALL_DIR" || die "git clone failed. For the private repo run 'gh auth login' or configure git credentials."
fi

if printf '%s' "$REF" | grep -Eq '^[0-9a-fA-F]{40}$'; then
    if ! git -C "$INSTALL_DIR" cat-file -e "${REF}^{commit}" 2>/dev/null; then
        git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF" || die "cannot fetch requested commit $REF from $REPO_URL"
    fi
    git -C "$INSTALL_DIR" checkout --detach "$REF" || die "git checkout $REF failed"
else
    if git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF" 2>/dev/null; then
        git -C "$INSTALL_DIR" checkout --detach FETCH_HEAD || die "git checkout FETCH_HEAD for $REF failed"
    else
        git -C "$INSTALL_DIR" checkout --detach "$REF" || die "git checkout $REF failed"
    fi
fi

HEAD_SHA="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>/dev/null | tr -d '\r')"
[ -n "$HEAD_SHA" ] || die "cannot resolve HEAD after checkout"
if printf '%s' "$REF" | grep -Eq '^[0-9a-fA-F]{40}$'; then
    REF_LOWER="$(printf '%s' "$REF" | tr 'A-F' 'a-f')"
    [ "$HEAD_SHA" = "$REF_LOWER" ] || die "HEAD mismatch: requested $REF but HEAD is $HEAD_SHA"
fi
log "HEAD: $HEAD_SHA"

PROJECT="$INSTALL_DIR/src/OpenDeepWiki/OpenDeepWiki.csproj"
[ -f "$PROJECT" ] || die "backend project not found after checkout: $PROJECT"

# --- 2. Publish the host-native backend ------------------------------------
mkdir -p "$PUBLISH_DIR" "$DATA_DIR"
PREVIOUS_HEAD=""
if [ -f "$MARKER" ]; then
    PREVIOUS_HEAD="$(sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([0-9a-fA-F]*\)".*/\1/p' "$MARKER" | head -n 1 || true)"
fi

NEEDS_BUILD=false
if ! $SKIP_BUILD; then
    if $FORCE_BUILD || [ ! -f "$PUBLISH_DLL" ] || [ "$PREVIOUS_HEAD" != "$HEAD_SHA" ]; then
        NEEDS_BUILD=true
    fi
fi
if $SKIP_BUILD && [ ! -f "$PUBLISH_DLL" ]; then
    die "--skip-build requested but publish output is missing: $PUBLISH_DLL"
fi
if $NEEDS_BUILD; then
    log "publishing backend (Release) -> $PUBLISH_DIR"
    dotnet publish "$PROJECT" -c Release -o "$PUBLISH_DIR" --nologo || die "dotnet publish failed"
    [ -f "$PUBLISH_DLL" ] || die "dotnet publish did not produce $PUBLISH_DLL"
    log "publish completed"
else
    log "publish output is current for $HEAD_SHA"
fi

# --- 3. Write the keyless launcher -----------------------------------------
cat > "$LAUNCHER" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
PORT="${OPENDEEPWIKI_AGENT_PORT:-5265}"
TIMEOUT="${OPENDEEPWIKI_AGENT_TIMEOUT:-120}"
DATA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DATA_DIR/.." && pwd)"
PUBLISH_DIR="$ROOT/publish"
DLL="$PUBLISH_DIR/OpenDeepWiki.dll"
BASE_URL="http://127.0.0.1:$PORT"

log() { printf '[opendeepwiki-agent] %s\n' "$*"; }
health_check() { curl -fsS -m 2 "$BASE_URL/health" >/dev/null 2>&1; }

[ -f "$DLL" ] || { log "FAIL: $DLL not found. Run scripts/install-opendeepwiki-agent.sh again."; exit 1; }
if health_check; then
    log "already healthy at $BASE_URL"
    exit 0
fi
command -v dotnet >/dev/null 2>&1 || { log "FAIL: dotnet is not installed or not on PATH."; exit 1; }

mkdir -p "$DATA_DIR/repositories"
DB="$DATA_DIR/opendeepwiki.db"
export ASPNETCORE_ENVIRONMENT=Production
export ASPNETCORE_URLS="$BASE_URL"
export Database__Type=sqlite
export ConnectionStrings__Default="Data Source=$DB"
export DB_TYPE=sqlite
export CONNECTION_STRING="Data Source=$DB"
export REPOSITORIES_DIRECTORY="$DATA_DIR/repositories"
export JWT_SECRET_KEY="${JWT_SECRET_KEY:-OpenDeepWiki-Agent-Local-Only-Secret-Key-Change-For-Production-2026}"
export CHAT_REQUEST_TYPE=OpenCodeCli
export CHAT_MODEL=
export CHAT_API_KEY=
export WIKI_CATALOG_REQUEST_TYPE=OpenCodeCli
export WIKI_CATALOG_MODEL=
export WIKI_CATALOG_API_KEY=
export WIKI_CONTENT_REQUEST_TYPE=OpenCodeCli
export WIKI_CONTENT_MODEL=
export WIKI_CONTENT_API_KEY=
export WIKI_TRANSLATION_REQUEST_TYPE=OpenCodeCli
export WIKI_TRANSLATION_MODEL=
export WIKI_TRANSLATION_API_KEY=
export AGENT_CLI_OPENCODE_AGENT=opendeepwiki

cd "$PUBLISH_DIR"
if [ "${1:-}" = "--foreground" ]; then
    exec dotnet "$DLL"
fi
nohup dotnet "$DLL" >"$DATA_DIR/server.out.log" 2>"$DATA_DIR/server.err.log" &
PID=$!
printf '%s' "$PID" > "$DATA_DIR/server.pid"
DEADLINE=$(( $(date +%s) + TIMEOUT ))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    sleep 0.5
    if health_check; then
        log "started pid=$PID url=$BASE_URL"
        exit 0
    fi
    if ! kill -0 "$PID" 2>/dev/null; then
        log "exited early; see $DATA_DIR/server.err.log"
        tail -n 20 "$DATA_DIR/server.err.log" 2>/dev/null || true
        exit 1
    fi
done
log "health check timed out after $TIMEOUT s. See $DATA_DIR/server.err.log"
exit 1
EOF
chmod +x "$LAUNCHER" 2>/dev/null || true
log "wrote launcher: $LAUNCHER"

INSTALLED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$MARKER" <<EOF
{
  "id": "opendeepwiki-agent",
  "repo": "$REPO_URL",
  "ref": "$REF",
  "commit": "$HEAD_SHA",
  "installedAt": "$INSTALLED_AT",
  "port": $PORT,
  "mcpUrl": "$BASE_URL/api/mcp",
  "providers": ["OpenCodeCli"]
}
EOF
log "wrote install marker: $MARKER"

if ! command -v opencode >/dev/null 2>&1; then
    warn "opencode CLI is not on PATH; OpenCodeCli provider calls need opencode on the host PATH."
fi

# --- 4. Start the service and require health --------------------------------
if ! $NO_START; then
    log "starting host-native service ..."
    bash "$LAUNCHER" || die "service did not become healthy. See $DATA_DIR/server.err.log"
else
    log "service not started (--no-start)"
fi

log "OK"
cat <<EOF

Next:
  Health : $BASE_URL/health
  MCP    : $BASE_URL/api/mcp   (repo-scoped: /api/mcp/{owner}/{repo})
  Start  : bash "$LAUNCHER"
  Global : opencode.jsonc mcp.opendeepwiki-agent -> http://127.0.0.1:5265/api/mcp (auto-start plugin: opendeepwiki-agent-autostart.js)
  Apply  : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config
  Verify : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config --verify
EOF
