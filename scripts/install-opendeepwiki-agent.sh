#!/usr/bin/env bash
# scripts/install-opendeepwiki-agent.sh
# Keyless OpenDeepWiki agent fork installer (Linux/macOS bash port of
# scripts/install-opendeepwiki-agent.ps1).
#
# Clones ezreal12/opendeepwiki-agent at a pinned commit into
# ~/.opendeepwiki-agent, publishes the .NET 10 backend into
# ~/.opendeepwiki-agent/publish, writes the keyless launcher
# ~/.opendeepwiki-agent/data/run-opendeepwiki-agent.sh, and starts (or restarts)
# the service on http://127.0.0.1:5265. No OpenDeepWiki LLM API key is required.

set -euo pipefail

SCRIPT_TAG="opendeepwiki-agent"
REPO_URL="https://github.com/ezreal12/opendeepwiki-agent.git"
REF="e4068d0fb3aff95c1ea81bcb0547af3fee040305"
INSTALL_DIR="${OPENDEEPWIKI_AGENT_INSTALL_DIR:-$HOME/.opendeepwiki-agent}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH_FILE="$SCRIPT_DIR/patches/opendeepwiki-agent-fixes.patch"
PORT=5265
DRY_RUN=false
SKIP_BUILD=false
FORCE_BUILD=false
NO_START=false
VERBOSE=false

log() { printf '[%s] %s\n' "$SCRIPT_TAG" "$*"; }
warn() { printf '[%s] WARN: %s\n' "$SCRIPT_TAG" "$*" >&2; }
die() { printf '[%s] FAIL: %s\n' "$SCRIPT_TAG" "$*" >&2; exit 1; }

usage() {
    cat <<'EOF'
Usage: scripts/install-opendeepwiki-agent.sh [options]

  --ref REF         Commit SHA, tag or branch to install
                    (default e4068d0fb3aff95c1ea81bcb0547af3fee040305)
  --dir DIR         Install directory (default ~/.opendeepwiki-agent)
  --port PORT       Local HTTP port for the backend and install marker
                    (default 5265)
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
        --port) [ "$#" -ge 2 ] || die "--port needs a value"; PORT="$2"; shift 2 ;;
        --dry-run) DRY_RUN=true; shift ;;
        --skip-build) SKIP_BUILD=true; shift ;;
        --force-build) FORCE_BUILD=true; shift ;;
        --no-start) NO_START=true; shift ;;
        --verbose) VERBOSE=true; shift ;;
        -h|--help) usage; exit 0 ;;
        *) die "unknown argument: $1 (see --help)" ;;
    esac
done

case "$PORT" in
    ''|*[!0-9]*) die "invalid --port value: $PORT (expected 1..65535)" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    die "invalid --port value: $PORT (expected 1..65535)"
fi

command -v git >/dev/null 2>&1 || die "git is not installed or not on PATH"
command -v dotnet >/dev/null 2>&1 || die "dotnet is not installed or not on PATH (.NET 10 SDK is required)"

DOTNET_RAW="$(dotnet --version 2>&1)" || die "dotnet --version failed: $DOTNET_RAW"
DOTNET_VERSION="$(printf '%s\n' "$DOTNET_RAW" | head -n 1 | tr -d '\r')"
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

MARKER_TMP=""
LAUNCHER_SRC=""
LAUNCHER_TMP=""
cleanup() {
    if [ -n "$MARKER_TMP" ]; then rm -f "$MARKER_TMP" 2>/dev/null || true; fi
    if [ -n "$LAUNCHER_SRC" ]; then rm -f "$LAUNCHER_SRC" 2>/dev/null || true; fi
    if [ -n "$LAUNCHER_TMP" ]; then rm -f "$LAUNCHER_TMP" 2>/dev/null || true; fi
}
trap cleanup EXIT

log "repo:        $REPO_URL"
log "ref:         $REF"
log "install dir: $INSTALL_DIR"
log "publish dir: $PUBLISH_DIR"
log "port:        $PORT"
log "dotnet:      $DOTNET_VERSION"

if $DRY_RUN; then
    log "DRY RUN - would clone or update $REPO_URL at $REF into $INSTALL_DIR"
    log "DRY RUN - would run dotnet publish src/OpenDeepWiki/OpenDeepWiki.csproj -c Release -o $PUBLISH_DIR"
    log "DRY RUN - would write $LAUNCHER (default port $PORT)"
    if $NO_START; then
        log "DRY RUN - would not start the service (--no-start)"
    else
        log "DRY RUN - would restart the service and wait for $BASE_URL/health"
    fi
    exit 0
fi

# --- 0. Inspect the previous marker (no silent fallback on corrupt state) ----
PREVIOUS_HEAD=""
if [ -e "$MARKER" ]; then
    if [ ! -f "$MARKER" ]; then
        die "cannot parse existing install marker $MARKER: not a regular file"
    fi
    MARKER_CONTENT="$(cat "$MARKER" 2>&1)" || die "cannot parse existing install marker $MARKER: $MARKER_CONTENT"
    MARKER_TRIMMED="$(printf '%s' "$MARKER_CONTENT" | tr -d '\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    case "$MARKER_TRIMMED" in
        '{'*'}') ;;
        *) die "cannot parse existing install marker $MARKER: incomplete JSON" ;;
    esac
    PREVIOUS_HEAD="$(printf '%s\n' "$MARKER_CONTENT" | sed -n 's/.*"commit"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | tr -d '\r')"
    [ -n "$PREVIOUS_HEAD" ] || die "existing install marker is missing 'commit': $MARKER"
    case "$MARKER_CONTENT" in
        *'"port"'*)
            MARKER_PORT="$(printf '%s\n' "$MARKER_CONTENT" | sed -n 's/.*"port"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1 | tr -d '\r')"
            case "$MARKER_PORT" in
                ''|*[!0-9]*) die "existing install marker has invalid 'port' in $MARKER: $MARKER_PORT" ;;
            esac
            if [ "$MARKER_PORT" -lt 1 ] || [ "$MARKER_PORT" -gt 65535 ]; then
                die "existing install marker has out-of-range 'port' ($MARKER_PORT) in $MARKER"
            fi
            if [ "$MARKER_PORT" -ne "$PORT" ]; then
                log "migrating install marker port $MARKER_PORT -> $PORT"
            fi
            ;;
        *)
            log "migrating install marker: missing port -> $PORT"
            ;;
    esac
fi

# --- 1. Clone or update the fork at the requested ref -----------------------
if [ -d "$INSTALL_DIR/.git" ]; then
    log "using existing clone: $INSTALL_DIR"
    ORIGIN_URL="$(git -C "$INSTALL_DIR" remote get-url origin 2>&1)" || die "cannot read existing clone origin: $ORIGIN_URL"
    case "$ORIGIN_URL" in
        *opendeepwiki-agent*) ;;
        *) die "existing clone origin is not opendeepwiki-agent: $ORIGIN_URL" ;;
    esac
    DIRTY="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>&1)" || die "git status failed in $INSTALL_DIR: $DIRTY"
    [ -z "$DIRTY" ] || die "working tree has uncommitted tracked changes: $INSTALL_DIR. Clean it and retry."
    git -C "$INSTALL_DIR" fetch --tags --prune origin || die "git fetch failed. For the private repo run 'gh auth login' or configure git credentials."
else
    if [ -d "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
        die "InstallDir exists but is not a git clone: $INSTALL_DIR"
    fi
    log "cloning $REPO_URL ..."
    git clone "$REPO_URL" "$INSTALL_DIR" || die "git clone failed. For the private repo run 'gh auth login' or configure git credentials."
fi

is_full_sha() {
    printf '%s' "$1" | grep -Eq '^[0-9a-fA-F]{40}$'
}

is_shallow_repo() {
    [ "$(git -C "$INSTALL_DIR" rev-parse --is-shallow-repository 2>/dev/null | tr -d '\r')" = "true" ]
}

fetch_full_history() {
    if is_shallow_repo; then
        git -C "$INSTALL_DIR" fetch --unshallow --tags --prune origin "+refs/heads/*:refs/remotes/origin/*"
    else
        git -C "$INSTALL_DIR" fetch --tags --prune origin "+refs/heads/*:refs/remotes/origin/*"
    fi
}

IS_FULL_SHA=false
if is_full_sha "$REF"; then
    IS_FULL_SHA=true
    if ! git -C "$INSTALL_DIR" cat-file -e "${REF}^{commit}" 2>/dev/null; then
        log "fetching commit $REF from origin ..."
        if ! git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF"; then
            warn "direct fetch of commit $REF failed; fetching full history from origin"
            fetch_full_history || die "cannot fetch requested commit $REF from $REPO_URL"
        fi
        git -C "$INSTALL_DIR" cat-file -e "${REF}^{commit}" 2>/dev/null || die "cannot fetch requested commit $REF from $REPO_URL"
    fi
    git -C "$INSTALL_DIR" checkout --detach "$REF" || die "git checkout $REF failed"
else
    # Resolve branches/tags against origin; never silently fall back to a stale local ref.
    git -C "$INSTALL_DIR" fetch --depth 1 origin "$REF" || die "cannot resolve ref $REF from $REPO_URL"
    git -C "$INSTALL_DIR" checkout --detach FETCH_HEAD || die "git checkout $REF failed"
fi

HEAD_SHA="$(git -C "$INSTALL_DIR" rev-parse HEAD 2>&1)" || die "cannot resolve HEAD after checkout: $HEAD_SHA"
HEAD_SHA="$(printf '%s' "$HEAD_SHA" | tr -d '\r\n')"
[ -n "$HEAD_SHA" ] || die "cannot resolve HEAD after checkout"
if $IS_FULL_SHA; then
    REF_LOWER="$(printf '%s' "$REF" | tr 'A-F' 'a-f')"
    [ "$HEAD_SHA" = "$REF_LOWER" ] || die "HEAD mismatch: requested $REF but HEAD is $HEAD_SHA"
fi
log "HEAD: $HEAD_SHA"

# --- 1b. Apply local opencode-config patch fixes (fail-closed) --------------
if [ -f "$PATCH_FILE" ]; then
    log "applying patch: $PATCH_FILE"
    if ! PATCH_CHECK_OUT="$(git -C "$INSTALL_DIR" apply --check "$PATCH_FILE" 2>&1)"; then
        die "git apply --check failed for $PATCH_FILE: $PATCH_CHECK_OUT"
    fi
    if ! PATCH_APPLY_OUT="$(git -C "$INSTALL_DIR" apply "$PATCH_FILE" 2>&1)"; then
        die "git apply failed for $PATCH_FILE: $PATCH_APPLY_OUT"
    fi
    log "applied patch: $PATCH_FILE"
else
    log "no local patch to apply: $PATCH_FILE"
fi

PROJECT="$INSTALL_DIR/src/OpenDeepWiki/OpenDeepWiki.csproj"
[ -f "$PROJECT" ] || die "backend project not found after checkout: $PROJECT"

# --- 2. Publish the host-native backend ------------------------------------
mkdir -p "$PUBLISH_DIR" "$DATA_DIR" || die "cannot create install directories under $INSTALL_DIR"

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
LAUNCHER_SRC="$LAUNCHER.tmpl.$$"
LAUNCHER_TMP="$LAUNCHER.tmp.$$"
cat > "$LAUNCHER_SRC" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail

DATA_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$DATA_DIR/.." && pwd)"
PUBLISH_DIR="$ROOT/publish"
DLL="$PUBLISH_DIR/OpenDeepWiki.dll"
PID_FILE="$DATA_DIR/server.pid"
PORT="${OPENDEEPWIKI_AGENT_PORT:-__PORT__}"
TIMEOUT="${OPENDEEPWIKI_AGENT_TIMEOUT:-120}"
FOREGROUND=false
RESTART=false

log() { printf '[opendeepwiki-agent] %s\n' "$*"; }
warn() { printf '[opendeepwiki-agent] WARN: %s\n' "$*" >&2; }
fail() { printf '[opendeepwiki-agent] FAIL: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --port) [ "$#" -ge 2 ] || fail "--port needs a value"; PORT="$2"; shift 2 ;;
        --timeout) [ "$#" -ge 2 ] || fail "--timeout needs a value"; TIMEOUT="$2"; shift 2 ;;
        --foreground) FOREGROUND=true; shift ;;
        --restart) RESTART=true; shift ;;
        *) fail "unknown argument: $1" ;;
    esac
done

case "$PORT" in
    ''|*[!0-9]*) fail "invalid port: $PORT (expected 1..65535)" ;;
esac
if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then
    fail "invalid port: $PORT (expected 1..65535)"
fi
case "$TIMEOUT" in
    ''|*[!0-9]*) fail "invalid timeout: $TIMEOUT" ;;
esac

BASE_URL="http://127.0.0.1:$PORT"

if [ ! -f "$DLL" ]; then
    fail "$DLL not found. Run scripts/install-opendeepwiki-agent.sh again."
fi
if ! command -v dotnet >/dev/null 2>&1; then
    fail "dotnet is not installed or not on PATH."
fi
if ! command -v curl >/dev/null 2>&1; then
    fail "curl is not installed or not on PATH."
fi

health_check() { curl -fsS -m 2 "$BASE_URL/health" >/dev/null 2>&1; }

pid_alive() {
    local pid="$1" st
    kill -0 "$pid" 2>/dev/null || return 1
    st="$(ps -p "$pid" -o stat= 2>/dev/null | tr -d '[:space:]' || true)"
    case "$st" in
        Z*) return 1 ;;
    esac
    return 0
}

get_recorded_pid() {
    if [ ! -e "$PID_FILE" ]; then
        return 0
    fi
    local raw
    if ! raw="$(cat "$PID_FILE" 2>/dev/null)"; then
        warn "cannot read $PID_FILE"
        return 0
    fi
    raw="$(printf '%s' "$raw" | tr -d '[:space:]')"
    case "$raw" in
        ''|*[!0-9]*) warn "invalid pid in $PID_FILE : '$raw'"; return 0 ;;
    esac
    if pid_alive "$raw"; then
        printf '%s' "$raw"
    fi
}

PROC_ENUM_ERROR=""
AGENT_PIDS=""
list_agent_pids() {
    PROC_ENUM_ERROR=""
    local pids="" rec line pid cmd ps_out
    rec="$(get_recorded_pid)"
    if [ -n "$rec" ]; then
        pids="$rec"
    fi
    if ! ps_out="$(ps -ax -o pid=,command= 2>&1)"; then
        PROC_ENUM_ERROR="$ps_out"
        warn "cannot enumerate dotnet processes: $ps_out"
        ps_out=""
    fi
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        pid="${line%% *}"
        cmd="${line#* }"
        case "$pid" in
            ''|*[!0-9]*) continue ;;
        esac
        case "$cmd" in
            *"$DLL"*)
                pid_alive "$pid" || continue
                case " $pids " in
                    *" $pid "*) ;;
                    *) pids="$pids $pid" ;;
                esac
                ;;
        esac
    done <<< "$ps_out"
    AGENT_PIDS="$(printf '%s' "$pids" | sed 's/^ *//;s/ *$//')"
}

stop_agent_instance() {
    local pids pid alive deadline extra
    list_agent_pids
    pids="$AGENT_PIDS"
    if [ -z "$pids" ]; then
        if health_check; then
            extra=""
            if [ -n "$PROC_ENUM_ERROR" ]; then extra=" (process enumeration error: $PROC_ENUM_ERROR)"; fi
            fail "service is healthy at $BASE_URL but no matching local dotnet process was found for $DLL$extra"
        fi
        return 0
    fi
    for pid in $pids; do
        if kill "$pid" 2>/dev/null; then
            log "stopping pid=$pid"
        elif pid_alive "$pid"; then
            fail "cannot stop pid=$pid"
        fi
    done
    deadline=$(( $(date +%s) + 15 ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
        alive=""
        for pid in $pids; do
            if pid_alive "$pid"; then alive="$alive $pid"; fi
        done
        [ -z "$alive" ] && break
        sleep 0.3
    done
    for pid in $pids; do
        if pid_alive "$pid"; then
            if kill -9 "$pid" 2>/dev/null; then
                log "force-stopped pid=$pid"
            elif pid_alive "$pid"; then
                fail "cannot force-stop pid=$pid"
            fi
        fi
    done
    deadline=$(( $(date +%s) + 15 ))
    while [ "$(date +%s)" -lt "$deadline" ]; do
        if ! health_check; then break; fi
        sleep 0.3
    done
    if health_check; then
        fail "service at $BASE_URL is still healthy after stopping the old process"
    fi
    if [ -e "$PID_FILE" ]; then
        rm -f "$PID_FILE" 2>/dev/null || warn "cannot remove stale $PID_FILE"
    fi
}

JWT_SECRET=""
load_jwt_secret() {
    if [ -n "${JWT_SECRET_KEY:-}" ]; then
        JWT_SECRET="$JWT_SECRET_KEY"
        return 0
    fi
    local secret_path="$DATA_DIR/jwt_secret.txt" existing generated
    if [ -e "$secret_path" ]; then
        if ! existing="$(cat "$secret_path" 2>/dev/null)"; then
            fail "cannot read JWT secret file $secret_path"
        fi
        existing="$(printf '%s' "$existing" | tr -d '\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
        if [ -z "$existing" ]; then
            fail "JWT secret file is empty: $secret_path"
        fi
        JWT_SECRET="$existing"
        return 0
    fi
    if command -v openssl >/dev/null 2>&1; then
        if ! generated="$(openssl rand -base64 48 | tr -d '\r\n')"; then
            fail "cannot generate JWT secret at $secret_path : openssl rand failed"
        fi
    elif [ -r /dev/urandom ] && command -v base64 >/dev/null 2>&1; then
        if ! generated="$(head -c 48 /dev/urandom | base64 | tr -d '\r\n')"; then
            fail "cannot generate JWT secret at $secret_path : /dev/urandom failed"
        fi
    else
        fail "cannot generate JWT secret at $secret_path : need openssl or /dev/urandom+base64"
    fi
    if [ -z "$generated" ]; then
        fail "cannot generate JWT secret at $secret_path : empty result"
    fi
    ( umask 077; printf '%s' "$generated" > "$secret_path" ) || fail "cannot write JWT secret at $secret_path"
    chmod 600 "$secret_path" 2>/dev/null || true
    log "generated per-install JWT secret: $secret_path"
    JWT_SECRET="$generated"
}

if ! $RESTART && ! $FOREGROUND && health_check; then
    RECORDED_PID="$(get_recorded_pid)"
    if [ -n "$RECORDED_PID" ]; then
        log "already running pid=$RECORDED_PID at $BASE_URL"
        exit 0
    fi
    fail "service is healthy at $BASE_URL but $PID_FILE does not record a live process; use --restart or free the port"
fi

mkdir -p "$DATA_DIR/repositories" || fail "cannot create $DATA_DIR/repositories"
load_jwt_secret
if $RESTART; then
    stop_agent_instance
fi

DB="$DATA_DIR/opendeepwiki.db"

# Git Bash/MSYS passes POSIX /c/... paths in env vars unchanged to the native
# Windows dotnet process; SQLite then fails to open the DB (Error 14).
native_path() {
    if command -v cygpath >/dev/null 2>&1; then
        cygpath -w "$1"
    else
        printf '%s' "$1"
    fi
}
DB_NATIVE="$(native_path "$DB")"
REPOS_DIR_NATIVE="$(native_path "$DATA_DIR/repositories")"

export ASPNETCORE_ENVIRONMENT=Production
export ASPNETCORE_URLS="$BASE_URL"
export Database__Type=sqlite
export ConnectionStrings__Default="Data Source=$DB_NATIVE"
export DB_TYPE=sqlite
export CONNECTION_STRING="Data Source=$DB_NATIVE"
export REPOSITORIES_DIRECTORY="$REPOS_DIR_NATIVE"
export JWT_SECRET_KEY="$JWT_SECRET"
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

cd "$PUBLISH_DIR" || fail "cannot change directory to $PUBLISH_DIR"
if $FOREGROUND; then
    exec dotnet "$DLL"
fi

nohup dotnet "$DLL" >"$DATA_DIR/server.out.log" 2>"$DATA_DIR/server.err.log" < /dev/null &
PID=$!
if ! printf '%s' "$PID" > "$PID_FILE"; then
    kill "$PID" 2>/dev/null || true
    fail "cannot write pid file $PID_FILE"
fi
DEADLINE=$(( $(date +%s) + TIMEOUT ))
while [ "$(date +%s)" -lt "$DEADLINE" ]; do
    sleep 0.5
    if ! pid_alive "$PID"; then
        EXIT_CODE=0
        wait "$PID" 2>/dev/null || EXIT_CODE=$?
        printf '[opendeepwiki-agent] FAIL: dotnet exited early with code %s\n' "$EXIT_CODE" >&2
        if [ -f "$DATA_DIR/server.err.log" ]; then
            tail -n 20 "$DATA_DIR/server.err.log" >&2 || true
        fi
        exit 1
    fi
    if health_check; then
        log "started pid=$PID url=$BASE_URL"
        exit 0
    fi
done
if pid_alive "$PID"; then
    kill -9 "$PID" 2>/dev/null || true
fi
printf '[opendeepwiki-agent] FAIL: health check timed out after %s s. See %s\n' "$TIMEOUT" "$DATA_DIR/server.err.log" >&2
if [ -f "$DATA_DIR/server.err.log" ]; then
    tail -n 20 "$DATA_DIR/server.err.log" >&2 || true
fi
exit 1
EOF
sed "s/__PORT__/$PORT/g" "$LAUNCHER_SRC" > "$LAUNCHER_TMP" || die "cannot write launcher: $LAUNCHER"
chmod +x "$LAUNCHER_TMP" || die "cannot make launcher executable: $LAUNCHER"
mv -f "$LAUNCHER_TMP" "$LAUNCHER" || die "cannot write launcher: $LAUNCHER"
LAUNCHER_SRC=""
LAUNCHER_TMP=""
log "wrote launcher: $LAUNCHER"

if ! command -v opencode >/dev/null 2>&1; then
    warn "opencode CLI is not on PATH; OpenCodeCli provider calls need opencode on the host PATH."
fi

# --- 4. Start or restart the service and require health ---------------------
if ! $NO_START; then
    log "restarting host-native service ..."
    LAUNCHER_RC=0
    bash "$LAUNCHER" --restart --port "$PORT" || LAUNCHER_RC=$?
    if [ "$LAUNCHER_RC" -ne 0 ]; then
        die "service did not become healthy after restart (launcher exit $LAUNCHER_RC). See $DATA_DIR/server.err.log"
    fi
else
    log "service not started (--no-start)"
fi

# --- 5. Write the install marker atomically only after success --------------
INSTALLED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
MARKER_TMP="$MARKER.tmp.$$"
if ! cat > "$MARKER_TMP" <<EOF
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
then
    die "cannot write install marker $MARKER"
fi
mv -f "$MARKER_TMP" "$MARKER" || die "cannot write install marker $MARKER"
MARKER_TMP=""
log "wrote install marker: $MARKER"

log "OK"
cat <<EOF

Next:
  Health : $BASE_URL/health
  MCP    : $BASE_URL/api/mcp   (repo-scoped: /api/mcp/{owner}/{repo})
  Start  : bash "$LAUNCHER"
  Global : opencode.jsonc mcp.opendeepwiki-agent -> http://127.0.0.1:$PORT/api/mcp (auto-start plugin: opendeepwiki-agent-autostart.js)
  Apply  : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config
  Verify : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config --verify
EOF
