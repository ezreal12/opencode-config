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
  --skip-build      Do not run dotnet publish (publish output must exist and match
                    the recorded install marker)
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
case "$REF" in
    ''|*'"'*|*'\'*) die "invalid --ref value: $REF" ;;
esac
case "$INSTALL_DIR" in
    ''|'/') die "invalid --dir value: $INSTALL_DIR" ;;
esac
INSTALL_DIR="${INSTALL_DIR%/}"

command -v git >/dev/null 2>&1 || die "git is not installed or not on PATH"
command -v dotnet >/dev/null 2>&1 || die "dotnet is not installed or not on PATH (.NET 10 SDK is required)"
command -v curl >/dev/null 2>&1 || die "curl is not installed or not on PATH"

if $SKIP_BUILD && $FORCE_BUILD; then
    die "cannot combine --skip-build and --force-build"
fi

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
APPLIED_PATCH_COPY="$DATA_DIR/applied-patch.patch"
BASE_URL="http://127.0.0.1:$PORT"

MARKER_TMP=""
LAUNCHER_SRC=""
LAUNCHER_TMP=""
PATCH_COPY_TMP=""
PUBLISH_STAGE=""
LAUNCHER_BACKUP=""
PUBLISH_BACKUP=""
ACTIVE_LAUNCHER=""
SWAPPED=false
HAD_PUBLISH=false
LAUNCHER_REPLACED=false
LAUNCHER_HAD_BEFORE=false
SERVICE_WAS_RUNNING_BEFORE=false
SERVICE_STOPPED_FOR_SWAP=false
SERVICE_STARTED=false
SERVICE_TOUCHED=false
PORT_MIGRATED=false
OLD_BASE_URL=""
PREVIOUS_PORT=""

cleanup() {
    if [ -n "$MARKER_TMP" ]; then rm -f "$MARKER_TMP" 2>/dev/null || true; fi
    if [ -n "$LAUNCHER_SRC" ]; then rm -f "$LAUNCHER_SRC" 2>/dev/null || true; fi
    if [ -n "$LAUNCHER_TMP" ]; then rm -f "$LAUNCHER_TMP" 2>/dev/null || true; fi
    if [ -n "$PATCH_COPY_TMP" ]; then rm -f "$PATCH_COPY_TMP" 2>/dev/null || true; fi
    if [ -n "$PUBLISH_STAGE" ] && [ -d "$PUBLISH_STAGE" ]; then
        rm -rf "$PUBLISH_STAGE" 2>/dev/null || true
    fi
}
trap cleanup EXIT

sha256_file() {
    local file="$1" out=""
    if command -v sha256sum >/dev/null 2>&1; then
        out="$(sha256sum "$file" 2>/dev/null)" || return 1
        out="${out%% *}"
    elif command -v shasum >/dev/null 2>&1; then
        out="$(shasum -a 256 "$file" 2>/dev/null)" || return 1
        out="${out%% *}"
    elif command -v openssl >/dev/null 2>&1; then
        out="$(openssl dgst -sha256 "$file" 2>/dev/null)" || return 1
        out="${out##* }"
    else
        return 1
    fi
    out="$(printf '%s' "$out" | tr -d '\r\n' | tr 'A-F' 'a-f')"
    [ "${#out}" -eq 64 ] || return 1
    case "$out" in *[!0-9a-f]*) return 1 ;; esac
    printf '%s' "$out"
}

sha256_string() {
    local out=""
    if command -v sha256sum >/dev/null 2>&1; then
        out="$(printf '%s' "$1" | sha256sum 2>/dev/null)" || return 1
    elif command -v shasum >/dev/null 2>&1; then
        out="$(printf '%s' "$1" | shasum -a 256 2>/dev/null)" || return 1
    elif command -v openssl >/dev/null 2>&1; then
        out="$(printf '%s' "$1" | openssl dgst -sha256 2>/dev/null)" || return 1
    else
        return 1
    fi
    case "$out" in
        *"= "*) out="${out##* }" ;;
        *) out="${out%% *}" ;;
    esac
    out="$(printf '%s' "$out" | tr -d '\r\n' | tr 'A-F' 'a-f')"
    [ "${#out}" -eq 64 ] || return 1
    case "$out" in *[!0-9a-f]*) return 1 ;; esac
    printf '%s' "$out"
}

make_unique_path() {
    local base="$1" i=0 cand
    while [ "$i" -lt 1000 ]; do
        cand="${base}.$$.$i"
        if [ ! -e "$cand" ]; then printf '%s' "$cand"; return 0; fi
        i=$((i + 1))
    done
    return 1
}

make_temp_file() {
    local base="$1" cand=""
    if command -v mktemp >/dev/null 2>&1; then
        cand="$(mktemp "${base}.XXXXXX")" || return 1
        printf '%s' "$cand"
        return 0
    fi
    cand="$(make_unique_path "$base")" || return 1
    ( set -C; : > "$cand" ) 2>/dev/null || return 1
    printf '%s' "$cand"
}

remove_tree() {
    local target="$1"
    case "$target" in
        ''|'/'|'.'|'..') return 1 ;;
    esac
    case "$target" in
        "$INSTALL_DIR"/*) rm -rf "$target" ;;
        *) return 1 ;;
    esac
}

json_get_string() {
    local body="$1" key="$2"
    printf '%s\n' "$body" | tr -d '\r' | sed -n 's/.*"'"$key"'"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1
}

json_get_number() {
    local body="$1" key="$2"
    printf '%s\n' "$body" | tr -d '\r' | sed -n 's/.*"'"$key"'"[[:space:]]*:[[:space:]]*\([0-9][0-9]*\).*/\1/p' | head -n 1
}

json_get_bool() {
    local body="$1" key="$2"
    if printf '%s\n' "$body" | tr -d '\r' | grep -Eq '"'"$key"'"[[:space:]]*:[[:space:]]*true'; then
        printf 'true'
    elif printf '%s\n' "$body" | tr -d '\r' | grep -Eq '"'"$key"'"[[:space:]]*:[[:space:]]*false'; then
        printf 'false'
    fi
}

validate_sha256_field() {
    local name="$1" value="$2"
    [ -z "$value" ] && return 0
    case "$value" in *[!0-9a-f]*) die "existing install marker has invalid '$name' in $MARKER: $value" ;; esac
    [ "${#value}" -eq 64 ] || die "existing install marker has invalid '$name' in $MARKER: $value"
}

health_check_url() {
    local base="${1%/}" body
    body="$(curl -fsS -m 3 "$base/health" 2>/dev/null)" || return 1
    printf '%s' "$body" | tr -d '\r' | grep -Eq '"status"[[:space:]]*:[[:space:]]*"healthy"'
}

ready_check_url() {
    local base="${1%/}" body
    body="$(curl -fsS -m 3 "$base/ready" 2>/dev/null)" || return 1
    printf '%s' "$body" | tr -d '\r' | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ready"'
}

version_check_url() {
    local base="${1%/}" expected="${2:-}" body version expected_lower
    body="$(curl -fsS -m 3 "$base/api/system/version" 2>/dev/null)" || return 1
    body="$(printf '%s' "$body" | tr -d '\r\n')"
    printf '%s' "$body" | grep -Eq '"success"[[:space:]]*:[[:space:]]*true' || return 1
    printf '%s' "$body" | grep -Eq '"productName"[[:space:]]*:[[:space:]]*"OpenDeepWiki"' || return 1
    if [ -n "$expected" ]; then
        version="$(printf '%s' "$body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
        [ -n "$version" ] || return 1
        version="$(printf '%s' "$version" | tr 'A-F' 'a-f')"
        expected_lower="$(printf '%s' "$expected" | tr 'A-F' 'a-f')"
        case "$version" in
            *"$expected_lower"*) ;;
            *) return 1 ;;
        esac
    fi
    return 0
}

service_current_for_commit() {
    local base="$1" expected="$2"
    health_check_url "$base" && ready_check_url "$base" && version_check_url "$base" "$expected"
}

managed_dotnet_pids() {
    MANAGED_PIDS=""
    MANAGED_PIDS_ERROR=""
    local out="" line pid cmd abs_dll=""
    if ! out="$(ps -ax -o pid=,command= 2>&1)"; then
        MANAGED_PIDS_ERROR="$out"
        return 1
    fi
    abs_dll="$PUBLISH_DLL"
    if [ -d "$INSTALL_DIR" ]; then
        abs_dll="$(cd "$INSTALL_DIR" 2>/dev/null && pwd)/publish/OpenDeepWiki.dll" || abs_dll="$PUBLISH_DLL"
    fi
    while IFS= read -r line; do
        [ -n "$line" ] || continue
        line="${line#"${line%%[![:space:]]*}"}"
        pid="${line%% *}"
        cmd="${line#* }"
        case "$pid" in ''|*[!0-9]*) continue ;; esac
        case "$cmd" in
            *"$abs_dll"*|*"$PUBLISH_DLL"*)
                case " $MANAGED_PIDS " in
                    *" $pid "*) ;;
                    *) MANAGED_PIDS="$MANAGED_PIDS $pid" ;;
                esac
                ;;
        esac
    done <<< "$out"
    MANAGED_PIDS="$(printf '%s' "$MANAGED_PIDS" | sed 's/^ *//;s/ *$//')"
    return 0
}

rollback_install() {
    local reason="${1:-failure}" rport
    local -a stop_args=()
    warn "rolling back install after $reason"
    if [ "${NO_START:-false}" != true ] && [ "${SERVICE_STARTED:-false}" = true ]; then
        stop_args=("--stop" "--port" "$PORT")
        if [ "${PORT_MIGRATED:-false}" = true ] && [ -n "${PREVIOUS_PORT:-}" ]; then stop_args+=("--previous-port" "$PREVIOUS_PORT"); fi
        if [ -n "${ACTIVE_LAUNCHER:-}" ] && [ -f "$ACTIVE_LAUNCHER" ]; then
            bash "$ACTIVE_LAUNCHER" "${stop_args[@]}" >/dev/null 2>&1 || warn "rollback: failed to stop new service via $ACTIVE_LAUNCHER"
        elif [ -f "$LAUNCHER" ]; then
            bash "$LAUNCHER" "${stop_args[@]}" >/dev/null 2>&1 || warn "rollback: failed to stop new service via $LAUNCHER"
        fi
    fi
    SERVICE_STARTED=false

    if [ "${SWAPPED:-false}" = true ]; then
        if [ "${HAD_PUBLISH:-false}" = true ] && [ -n "${PUBLISH_BACKUP:-}" ] && [ -d "$PUBLISH_BACKUP" ]; then
            if [ -d "$PUBLISH_DIR" ]; then
                if remove_tree "$PUBLISH_DIR"; then
                    if mv "$PUBLISH_BACKUP" "$PUBLISH_DIR"; then
                        PUBLISH_BACKUP=""
                        SWAPPED=false
                    else
                        warn "rollback: cannot restore previous publish from $PUBLISH_BACKUP"
                    fi
                else
                    warn "rollback: cannot remove failed publish $PUBLISH_DIR"
                fi
            elif [ -e "$PUBLISH_DIR" ]; then
                rm -f "$PUBLISH_DIR" 2>/dev/null || true
                if mv "$PUBLISH_BACKUP" "$PUBLISH_DIR"; then
                    PUBLISH_BACKUP=""
                    SWAPPED=false
                else
                    warn "rollback: cannot restore previous publish from $PUBLISH_BACKUP"
                fi
            else
                if mv "$PUBLISH_BACKUP" "$PUBLISH_DIR"; then
                    PUBLISH_BACKUP=""
                    SWAPPED=false
                else
                    warn "rollback: cannot restore previous publish from $PUBLISH_BACKUP"
                fi
            fi
        elif [ "${HAD_PUBLISH:-false}" = false ]; then
            if [ -d "$PUBLISH_DIR" ]; then remove_tree "$PUBLISH_DIR" || warn "rollback: cannot remove new publish $PUBLISH_DIR"; fi
            if [ -e "$PUBLISH_DIR" ] && [ ! -d "$PUBLISH_DIR" ]; then rm -f "$PUBLISH_DIR" 2>/dev/null || true; fi
            SWAPPED=false
        fi
    elif [ "${HAD_PUBLISH:-false}" = true ] && [ -n "${PUBLISH_BACKUP:-}" ] && [ -d "$PUBLISH_BACKUP" ] && [ ! -e "$PUBLISH_DIR" ]; then
        if mv "$PUBLISH_BACKUP" "$PUBLISH_DIR"; then
            PUBLISH_BACKUP=""
        else
            warn "rollback: cannot restore previous publish from $PUBLISH_BACKUP"
        fi
    fi

    if [ -n "${PUBLISH_STAGE:-}" ] && [ -d "$PUBLISH_STAGE" ]; then
        remove_tree "$PUBLISH_STAGE" || true
    fi
    PUBLISH_STAGE=""

    if [ "${LAUNCHER_REPLACED:-false}" = true ]; then
        if [ "${LAUNCHER_HAD_BEFORE:-false}" = true ] && [ -n "${LAUNCHER_BACKUP:-}" ] && [ -f "$LAUNCHER_BACKUP" ]; then
            if mv -f "$LAUNCHER_BACKUP" "$LAUNCHER"; then
                LAUNCHER_BACKUP=""
            else
                warn "rollback: cannot restore launcher $LAUNCHER"
            fi
        elif [ "${LAUNCHER_HAD_BEFORE:-false}" = false ]; then
            rm -f "$LAUNCHER" 2>/dev/null || true
        fi
        LAUNCHER_REPLACED=false
    fi

    if [ -n "${LAUNCHER_TMP:-}" ] && [ -e "$LAUNCHER_TMP" ]; then rm -f "$LAUNCHER_TMP" 2>/dev/null || true; fi
    LAUNCHER_TMP=""
    if [ -n "${LAUNCHER_SRC:-}" ] && [ -e "$LAUNCHER_SRC" ]; then rm -f "$LAUNCHER_SRC" 2>/dev/null || true; fi
    LAUNCHER_SRC=""

    if [ "${NO_START:-false}" != true ] && [ "${SERVICE_TOUCHED:-false}" = true ] && [ "${SERVICE_WAS_RUNNING_BEFORE:-false}" = true ]; then
        rport="$PORT"
        if [ "${PORT_MIGRATED:-false}" = true ] && [ -n "${PREVIOUS_PORT:-}" ]; then rport="$PREVIOUS_PORT"; fi
        if [ -f "$LAUNCHER" ]; then
            local -a restart_args=("--restart" "--port" "$rport")
            if [ "$rport" != "$PORT" ]; then restart_args+=("--previous-port" "$PORT"); fi
            bash "$LAUNCHER" "${restart_args[@]}" >/dev/null 2>&1 || warn "rollback: failed to restart previous service on port $rport"
        fi
    fi
    SERVICE_TOUCHED=false
    SERVICE_STOPPED_FOR_SWAP=false
}

log "repo:        $REPO_URL"
log "ref:         $REF"
log "install dir: $INSTALL_DIR"
log "publish dir: $PUBLISH_DIR"
log "port:        $PORT"
log "dotnet:      $DOTNET_VERSION"

if $DRY_RUN; then
    log "DRY RUN - would clone or update $REPO_URL at $REF into $INSTALL_DIR"
    log "DRY RUN - would run dotnet publish src/OpenDeepWiki/OpenDeepWiki.csproj -c Release into a staging directory and atomically swap it into $PUBLISH_DIR"
    log "DRY RUN - would write $LAUNCHER (default port $PORT)"
    if $NO_START; then
        log "DRY RUN - would not start the service (--no-start)"
    else
        log "DRY RUN - would restart the service and wait for $BASE_URL/health, /ready, /api/system/version"
    fi
    exit 0
fi

# --- 0. Inspect the previous marker (no silent fallback on corrupt state) ----
PREVIOUS_COMMIT=""
PREVIOUS_PATCH_SHA256=""
PREVIOUS_SOURCE_SHA256=""
PREVIOUS_PUBLISH_SHA256=""
PREVIOUS_BUILT_COMMIT=""
PREVIOUS_BUILT_PATCH_SHA256=""
PREVIOUS_BUILT_AT=""
PREVIOUS_STARTED=""
PREVIOUS_STARTED_AT=""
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
    PREVIOUS_COMMIT="$(json_get_string "$MARKER_CONTENT" "commit")"
    [ -n "$PREVIOUS_COMMIT" ] || die "existing install marker is missing 'commit': $MARKER"

    PREVIOUS_PATCH_SHA256="$(printf '%s' "$(json_get_string "$MARKER_CONTENT" "patchSha256")" | tr 'A-F' 'a-f')"
    PREVIOUS_SOURCE_SHA256="$(printf '%s' "$(json_get_string "$MARKER_CONTENT" "sourceDigest")" | tr 'A-F' 'a-f')"
    PREVIOUS_PUBLISH_SHA256="$(printf '%s' "$(json_get_string "$MARKER_CONTENT" "publishSha256")" | tr 'A-F' 'a-f')"
    PREVIOUS_BUILT_COMMIT="$(printf '%s' "$(json_get_string "$MARKER_CONTENT" "builtCommit")" | tr 'A-F' 'a-f')"
    PREVIOUS_BUILT_PATCH_SHA256="$(printf '%s' "$(json_get_string "$MARKER_CONTENT" "builtPatchSha256")" | tr 'A-F' 'a-f')"
    PREVIOUS_BUILT_AT="$(json_get_string "$MARKER_CONTENT" "builtAt")"
    PREVIOUS_STARTED="$(json_get_bool "$MARKER_CONTENT" "started")"
    PREVIOUS_STARTED_AT="$(json_get_string "$MARKER_CONTENT" "startedAt")"
    validate_sha256_field "patchSha256" "$PREVIOUS_PATCH_SHA256"
    validate_sha256_field "sourceDigest" "$PREVIOUS_SOURCE_SHA256"
    validate_sha256_field "publishSha256" "$PREVIOUS_PUBLISH_SHA256"
    validate_sha256_field "builtPatchSha256" "$PREVIOUS_BUILT_PATCH_SHA256"

    if printf '%s' "$MARKER_CONTENT" | tr -d '\r' | grep -Eq '"port"[[:space:]]*:'; then
        PREVIOUS_PORT="$(json_get_number "$MARKER_CONTENT" "port" | tr -d '\r')"
        case "$PREVIOUS_PORT" in
            ''|*[!0-9]*) die "existing install marker has invalid 'port' in $MARKER: $PREVIOUS_PORT" ;;
        esac
        if [ "$PREVIOUS_PORT" -lt 1 ] || [ "$PREVIOUS_PORT" -gt 65535 ]; then
            die "existing install marker has out-of-range 'port' ($PREVIOUS_PORT) in $MARKER"
        fi
        if [ "$PREVIOUS_PORT" -ne "$PORT" ]; then
            log "migrating install marker port $PREVIOUS_PORT -> $PORT"
        fi
    else
        log "migrating install marker: missing port -> $PORT"
    fi
fi

if [ -n "$PREVIOUS_PORT" ] && [ "$PREVIOUS_PORT" -ne "$PORT" ]; then
    PORT_MIGRATED=true
    OLD_BASE_URL="http://127.0.0.1:$PREVIOUS_PORT"
    if $NO_START; then
        if health_check_url "$OLD_BASE_URL"; then
            die "port migration from $PREVIOUS_PORT to $PORT requires stopping the running service at $OLD_BASE_URL; rerun without --no-start"
        fi
        if ! managed_dotnet_pids; then
            die "port migration from $PREVIOUS_PORT to $PORT cannot enumerate dotnet processes: $MANAGED_PIDS_ERROR"
        fi
        if [ -n "$MANAGED_PIDS" ]; then
            die "port migration from $PREVIOUS_PORT to $PORT found running managed service pid(s):$MANAGED_PIDS; rerun without --no-start"
        fi
    fi
fi

reverse_previous_patch() {
    local dirty="$1" cand chosen="" out="" last_err="" copy_sha=""
    local -a candidates=()
    if [ -f "$PATCH_FILE" ]; then candidates+=("$PATCH_FILE"); fi
    if [ -f "$APPLIED_PATCH_COPY" ]; then
        copy_sha="$(sha256_file "$APPLIED_PATCH_COPY" 2>/dev/null || true)"
        if [ -n "$PREVIOUS_PATCH_SHA256" ] && [ -n "$copy_sha" ] && [ "$copy_sha" != "$PREVIOUS_PATCH_SHA256" ]; then
            warn "saved applied patch copy hash $copy_sha differs from marker patchSha256 $PREVIOUS_PATCH_SHA256; trying it as a reverse candidate"
        fi
        candidates+=("$APPLIED_PATCH_COPY")
    fi
    if [ "${#candidates[@]}" -eq 0 ]; then
        die "working tree has uncommitted tracked changes in $INSTALL_DIR but no patch file is available to reverse: $dirty"
    fi
    for cand in "${candidates[@]}"; do
        if out="$(git -C "$INSTALL_DIR" apply --reverse --check "$cand" 2>&1)"; then
            chosen="$cand"
            break
        else
            last_err="$cand: $out"
        fi
    done
    if [ -z "$chosen" ]; then
        die "patch mismatch: existing tracked changes in $INSTALL_DIR do not match the recorded or current patch; refusing to discard changes. status: $dirty; check: $last_err"
    fi
    if ! out="$(git -C "$INSTALL_DIR" apply --reverse "$chosen" 2>&1)"; then
        die "git apply --reverse failed for $chosen: $out"
    fi
    log "reversed previously applied patch: $chosen"
}

# --- 1. Clone or update the fork at the requested ref -----------------------
if [ -d "$INSTALL_DIR/.git" ]; then
    log "using existing clone: $INSTALL_DIR"
    ORIGIN_URL="$(git -C "$INSTALL_DIR" remote get-url origin 2>&1)" || die "cannot read existing clone origin: $ORIGIN_URL"
    case "$ORIGIN_URL" in
        *opendeepwiki-agent*) ;;
        *) die "existing clone origin is not opendeepwiki-agent: $ORIGIN_URL" ;;
    esac
    DIRTY="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>&1)" || die "git status failed in $INSTALL_DIR: $DIRTY"
    if [ -n "$DIRTY" ]; then
        reverse_previous_patch "$DIRTY"
    fi
    DIRTY="$(git -C "$INSTALL_DIR" status --porcelain --untracked-files=no 2>&1)" || die "git status failed in $INSTALL_DIR: $DIRTY"
    [ -z "$DIRTY" ] || die "working tree has uncommitted tracked changes after reversing applied patch: $INSTALL_DIR. status: $DIRTY"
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

mkdir -p "$DATA_DIR" || die "cannot create data directory: $DATA_DIR"

# --- 1b. Apply local opencode-config patch fixes (fail-closed) --------------
PATCH_SHA256=""
if [ -f "$PATCH_FILE" ]; then
    PATCH_SHA256="$(sha256_file "$PATCH_FILE")" || die "cannot compute sha256 for patch $PATCH_FILE"
    log "applying patch: $PATCH_FILE (sha256 $PATCH_SHA256)"
    if ! PATCH_CHECK_OUT="$(git -C "$INSTALL_DIR" apply --check "$PATCH_FILE" 2>&1)"; then
        die "git apply --check failed for $PATCH_FILE: $PATCH_CHECK_OUT"
    fi
    if ! PATCH_APPLY_OUT="$(git -C "$INSTALL_DIR" apply "$PATCH_FILE" 2>&1)"; then
        die "git apply failed for $PATCH_FILE: $PATCH_APPLY_OUT"
    fi
    log "applied patch: $PATCH_FILE"
    PATCH_COPY_TMP="$(make_temp_file "$DATA_DIR/.applied-patch")" || die "cannot create applied patch temp copy in $DATA_DIR"
    cp "$PATCH_FILE" "$PATCH_COPY_TMP" || die "cannot copy applied patch $PATCH_FILE to $DATA_DIR"
    mv -f "$PATCH_COPY_TMP" "$APPLIED_PATCH_COPY" || die "cannot record applied patch copy: $APPLIED_PATCH_COPY"
    PATCH_COPY_TMP=""
else
    log "no local patch to apply: $PATCH_FILE"
    if [ -e "$APPLIED_PATCH_COPY" ]; then
        rm -f "$APPLIED_PATCH_COPY" || warn "cannot remove stale applied patch copy: $APPLIED_PATCH_COPY"
    fi
fi

SOURCE_SHA256="$(sha256_string "commit=$HEAD_SHA
patch=$PATCH_SHA256")" || die "cannot compute source digest"
log "source digest: $SOURCE_SHA256"

PROJECT="$INSTALL_DIR/src/OpenDeepWiki/OpenDeepWiki.csproj"
[ -f "$PROJECT" ] || die "backend project not found after checkout: $PROJECT"

# --- 2. Publish the host-native backend ------------------------------------
mkdir -p "$PUBLISH_DIR" "$DATA_DIR" || die "cannot create install directories under $INSTALL_DIR"

CURRENT_PUBLISH_SHA256=""
if [ -f "$PUBLISH_DLL" ]; then
    CURRENT_PUBLISH_SHA256="$(sha256_file "$PUBLISH_DLL")" || die "cannot compute sha256 for existing publish DLL: $PUBLISH_DLL"
fi

NEEDS_BUILD=false
BUILT_COMMIT=""
BUILT_PATCH_SHA256=""
PUBLISH_SHA256=""
BUILT_AT=""
STAGED_PUBLISH_SHA256=""

if $SKIP_BUILD; then
    SKIP_ISSUES=""
    [ -f "$PUBLISH_DLL" ] || SKIP_ISSUES="$SKIP_ISSUES; publish output is missing: $PUBLISH_DLL"
    if [ -n "$PATCH_SHA256" ] && [ -z "$PREVIOUS_PATCH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; install marker has no patchSha256 to prove the current patch is built"
    fi
    if [ "$PREVIOUS_PATCH_SHA256" != "$PATCH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; patch hash changed"
    fi
    if [ -n "$PREVIOUS_COMMIT" ] && [ "$PREVIOUS_COMMIT" != "$HEAD_SHA" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; commit changed ($PREVIOUS_COMMIT -> $HEAD_SHA)"
    fi
    if [ -z "$PREVIOUS_COMMIT" ] && [ -n "$PATCH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; no install marker exists for a patched --skip-build install"
    fi
    if [ -n "$PREVIOUS_COMMIT" ] && [ -z "$PREVIOUS_BUILT_COMMIT" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; install marker has no builtCommit"
    fi
    if [ -n "$PREVIOUS_BUILT_COMMIT" ] && [ "$PREVIOUS_BUILT_COMMIT" != "$HEAD_SHA" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; builtCommit mismatch ($PREVIOUS_BUILT_COMMIT -> $HEAD_SHA)"
    fi
    if [ -n "$PREVIOUS_BUILT_PATCH_SHA256" ] && [ "$PREVIOUS_BUILT_PATCH_SHA256" != "$PATCH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; builtPatchSha256 mismatch ($PREVIOUS_BUILT_PATCH_SHA256 -> $PATCH_SHA256)"
    fi
    if [ -n "$PREVIOUS_PUBLISH_SHA256" ] && [ -n "$CURRENT_PUBLISH_SHA256" ] && [ "$PREVIOUS_PUBLISH_SHA256" != "$CURRENT_PUBLISH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; publish hash does not match install marker (stale/corrupt)"
    fi
    if [ -z "$PREVIOUS_PUBLISH_SHA256" ] && [ -n "$PREVIOUS_COMMIT" ] && [ -n "$PATCH_SHA256" ]; then
        SKIP_ISSUES="$SKIP_ISSUES; install marker has no publishSha256 to prove the publish output"
    fi
    if [ -n "$SKIP_ISSUES" ]; then
        die "--skip-build rejected: ${SKIP_ISSUES#; }"
    fi
    BUILT_COMMIT="$HEAD_SHA"
    BUILT_PATCH_SHA256="$PATCH_SHA256"
    PUBLISH_SHA256="$CURRENT_PUBLISH_SHA256"
    BUILT_AT="$PREVIOUS_BUILT_AT"
    log "publish output is current for $HEAD_SHA (--skip-build, verified by marker hashes)"
else
    BUILD_REASONS=""
    if $FORCE_BUILD; then BUILD_REASONS="$BUILD_REASONS; ForceBuild"; fi
    if [ ! -f "$PUBLISH_DLL" ]; then BUILD_REASONS="$BUILD_REASONS; publish output missing"; fi
    if [ -z "$PREVIOUS_COMMIT" ]; then BUILD_REASONS="$BUILD_REASONS; install marker missing commit"; fi
    if [ -n "$PREVIOUS_COMMIT" ] && [ "$PREVIOUS_COMMIT" != "$HEAD_SHA" ]; then BUILD_REASONS="$BUILD_REASONS; commit changed ($PREVIOUS_COMMIT -> $HEAD_SHA)"; fi
    if [ "$PREVIOUS_PATCH_SHA256" != "$PATCH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; patch hash changed"; fi
    if [ "$PREVIOUS_SOURCE_SHA256" != "$SOURCE_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; source digest changed"; fi
    if [ -n "$PREVIOUS_COMMIT" ] && [ -z "$PREVIOUS_BUILT_COMMIT" ]; then BUILD_REASONS="$BUILD_REASONS; marker has no builtCommit"; fi
    if [ -n "$PREVIOUS_COMMIT" ] && [ -z "$PREVIOUS_PUBLISH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; marker has no publishSha256"; fi
    if [ -n "$CURRENT_PUBLISH_SHA256" ] && [ -n "$PREVIOUS_PUBLISH_SHA256" ] && [ "$PREVIOUS_PUBLISH_SHA256" != "$CURRENT_PUBLISH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; publish hash does not match marker (stale/corrupt)"; fi
    if [ -n "$PREVIOUS_BUILT_COMMIT" ] && [ "$PREVIOUS_BUILT_COMMIT" != "$HEAD_SHA" ]; then BUILD_REASONS="$BUILD_REASONS; builtCommit mismatch ($PREVIOUS_BUILT_COMMIT -> $HEAD_SHA)"; fi
    if [ -n "$PREVIOUS_BUILT_PATCH_SHA256" ] && [ "$PREVIOUS_BUILT_PATCH_SHA256" != "$PATCH_SHA256" ]; then BUILD_REASONS="$BUILD_REASONS; builtPatchSha256 mismatch"; fi
    if [ -n "$BUILD_REASONS" ]; then
        NEEDS_BUILD=true
        log "build required: ${BUILD_REASONS#; }"
    else
        NEEDS_BUILD=false
    fi

    if $NEEDS_BUILD; then
        log "publishing backend (Release) -> staging directory"
        PUBLISH_STAGE="$(mktemp -d "${INSTALL_DIR}/publish.staging.XXXXXX")" || die "cannot create publish staging directory under $INSTALL_DIR"
        PUBLISH_RC=0
        PUBLISH_LOG="$(
            dotnet publish "$PROJECT" -c Release -o "$PUBLISH_STAGE" --nologo 2>&1
        )" || PUBLISH_RC=$?
        if [ "$PUBLISH_RC" -ne 0 ]; then
            die "dotnet publish failed (exit $PUBLISH_RC): $PUBLISH_LOG"
        fi
        if $VERBOSE && [ -n "$PUBLISH_LOG" ]; then
            log "dotnet publish output: $PUBLISH_LOG"
        fi
        [ -f "$PUBLISH_STAGE/OpenDeepWiki.dll" ] || die "dotnet publish did not produce $PUBLISH_STAGE/OpenDeepWiki.dll"
        STAGED_PUBLISH_SHA256="$(sha256_file "$PUBLISH_STAGE/OpenDeepWiki.dll")" || die "cannot compute sha256 for staged publish DLL"
        log "publish completed (staged)"
        BUILT_COMMIT="$HEAD_SHA"
        BUILT_PATCH_SHA256="$PATCH_SHA256"
        PUBLISH_SHA256="$STAGED_PUBLISH_SHA256"
        BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    else
        BUILT_COMMIT="$PREVIOUS_BUILT_COMMIT"
        BUILT_PATCH_SHA256="$PREVIOUS_BUILT_PATCH_SHA256"
        PUBLISH_SHA256="$CURRENT_PUBLISH_SHA256"
        BUILT_AT="$PREVIOUS_BUILT_AT"
        log "publish output is current for $HEAD_SHA (commit/patch/source/publish hashes match)"
    fi
fi

# --- 3. Prepare the keyless launcher (temp until install succeeds) ----------
LAUNCHER_HAD_BEFORE=false
if [ -f "$LAUNCHER" ]; then LAUNCHER_HAD_BEFORE=true; fi
LAUNCHER_SRC="$(make_temp_file "$DATA_DIR/.launcher.src")" || die "cannot create launcher temp source in $DATA_DIR"
LAUNCHER_TMP="$(make_temp_file "$DATA_DIR/.launcher.tmp")" || die "cannot create launcher temp file in $DATA_DIR"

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
PREVIOUS_PORT=0
EXPECTED_COMMIT=""
FOREGROUND=false
RESTART=false
STOP_ONLY=false

log() { printf '[opendeepwiki-agent] %s\n' "$*"; }
warn() { printf '[opendeepwiki-agent] WARN: %s\n' "$*" >&2; }
fail() { printf '[opendeepwiki-agent] FAIL: %s\n' "$*" >&2; exit 1; }

while [ "$#" -gt 0 ]; do
    case "$1" in
        --port) [ "$#" -ge 2 ] || fail "--port needs a value"; PORT="$2"; shift 2 ;;
        --timeout) [ "$#" -ge 2 ] || fail "--timeout needs a value"; TIMEOUT="$2"; shift 2 ;;
        --foreground) FOREGROUND=true; shift ;;
        --restart) RESTART=true; shift ;;
        --previous-port) [ "$#" -ge 2 ] || fail "--previous-port needs a value"; PREVIOUS_PORT="$2"; shift 2 ;;
        --expected-commit) [ "$#" -ge 2 ] || fail "--expected-commit needs a value"; EXPECTED_COMMIT="$2"; shift 2 ;;
        --stop) STOP_ONLY=true; shift ;;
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
case "$PREVIOUS_PORT" in
    ''|*[!0-9]*) fail "invalid previous port: $PREVIOUS_PORT" ;;
esac
if [ "$PREVIOUS_PORT" -lt 0 ] || [ "$PREVIOUS_PORT" -gt 65535 ]; then
    fail "invalid previous port: $PREVIOUS_PORT"
fi

BASE_URL="http://127.0.0.1:$PORT"

if ! command -v curl >/dev/null 2>&1; then
    fail "curl is not installed or not on PATH."
fi
if ! $STOP_ONLY; then
    if [ ! -f "$DLL" ]; then
        fail "$DLL not found. Run scripts/install-opendeepwiki-agent.sh again."
    fi
    if ! command -v dotnet >/dev/null 2>&1; then
        fail "dotnet is not installed or not on PATH."
    fi
fi

health_ok_at() {
    local base="${1%/}" body
    body="$(curl -fsS -m 2 "$base/health" 2>/dev/null)" || return 1
    printf '%s' "$body" | tr -d '\r' | grep -Eq '"status"[[:space:]]*:[[:space:]]*"healthy"'
}

health_check() {
    health_ok_at "$BASE_URL"
}

ready_check() {
    local body
    body="$(curl -fsS -m 2 "$BASE_URL/ready" 2>/dev/null)" || return 1
    printf '%s' "$body" | tr -d '\r' | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ready"'
}

version_check() {
    local body version expected_lower
    body="$(curl -fsS -m 2 "$BASE_URL/api/system/version" 2>/dev/null)" || return 1
    body="$(printf '%s' "$body" | tr -d '\r\n')"
    printf '%s' "$body" | grep -Eq '"success"[[:space:]]*:[[:space:]]*true' || return 1
    printf '%s' "$body" | grep -Eq '"productName"[[:space:]]*:[[:space:]]*"OpenDeepWiki"' || return 1
    if [ -n "$EXPECTED_COMMIT" ]; then
        version="$(printf '%s' "$body" | sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)"
        [ -n "$version" ] || return 1
        version="$(printf '%s' "$version" | tr 'A-F' 'a-f')"
        expected_lower="$(printf '%s' "$EXPECTED_COMMIT" | tr 'A-F' 'a-f')"
        case "$version" in
            *"$expected_lower"*) ;;
            *) return 1 ;;
        esac
    fi
}

service_healthy() {
    health_check && ready_check && version_check
}

pid_alive() {
    local pid="$1" st
    kill -0 "$pid" 2>/dev/null || return 1
    st="$(ps -p "$pid" -o stat= 2>/dev/null | tr -d '[:space:]' || true)"
    case "$st" in
        Z*) return 1 ;;
    esac
    [ -n "$st" ] || return 1
    return 0
}

pid_matches_dll() {
    local pid="$1" cmd=""
    cmd="$(ps -p "$pid" -o command= 2>/dev/null | tr -d '\r' || true)"
    if [ -z "$cmd" ]; then
        cmd="$(ps -p "$pid" -o args= 2>/dev/null | tr -d '\r' || true)"
    fi
    [ -n "$cmd" ] || return 1
    case "$cmd" in
        *"$DLL"*) return 0 ;;
        *) return 1 ;;
    esac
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
        if pid_matches_dll "$raw"; then
            printf '%s' "$raw"
        else
            warn "recorded pid $raw in $PID_FILE does not reference $DLL; ignoring"
        fi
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
        line="${line#"${line%%[![:space:]]*}"}"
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
    local pids pid alive deadline extra hp target_base
    local -a check_ports=()
    check_ports+=("$PORT")
    if [ "$PREVIOUS_PORT" -gt 0 ] && [ "$PREVIOUS_PORT" -ne "$PORT" ]; then
        check_ports+=("$PREVIOUS_PORT")
    fi
    list_agent_pids
    if [ -n "$PROC_ENUM_ERROR" ]; then
        fail "cannot enumerate dotnet processes while stopping the managed service: $PROC_ENUM_ERROR"
    fi
    pids="$AGENT_PIDS"
    if [ -z "$pids" ]; then
        for hp in "${check_ports[@]}"; do
            target_base="http://127.0.0.1:$hp"
            if health_ok_at "$target_base"; then
                fail "service is healthy at $target_base but no matching local dotnet process was found for $DLL"
            fi
        done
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
            if ! pid_matches_dll "$pid"; then
                warn "pid $pid no longer matches $DLL; skipping force stop"
                continue
            fi
            if kill -9 "$pid" 2>/dev/null; then
                log "force-stopped pid=$pid"
            elif pid_alive "$pid"; then
                fail "cannot force-stop pid=$pid"
            fi
        fi
    done
    for hp in "${check_ports[@]}"; do
        target_base="http://127.0.0.1:$hp"
        deadline=$(( $(date +%s) + 15 ))
        while [ "$(date +%s)" -lt "$deadline" ]; do
            if ! health_ok_at "$target_base"; then break; fi
            sleep 0.3
        done
        if health_ok_at "$target_base"; then
            fail "service at $target_base is still healthy after stopping the old process"
        fi
    done
    if [ -e "$PID_FILE" ]; then
        rm -f "$PID_FILE" 2>/dev/null || warn "cannot remove stale $PID_FILE"
    fi
}

if $STOP_ONLY; then
    if $FOREGROUND; then
        fail "--stop cannot be combined with --foreground"
    fi
    stop_agent_instance
    log "stopped managed service"
    exit 0
fi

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

if ! $RESTART && ! $FOREGROUND && service_healthy; then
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
    if service_healthy; then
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
rm -f "$LAUNCHER_SRC" 2>/dev/null || true
LAUNCHER_SRC=""
ACTIVE_LAUNCHER="$LAUNCHER_TMP"

SERVICE_WAS_RUNNING_BEFORE=false
if health_check_url "$BASE_URL"; then
    SERVICE_WAS_RUNNING_BEFORE=true
fi
if [ "$PORT_MIGRATED" = true ] && [ -n "$OLD_BASE_URL" ] && health_check_url "$OLD_BASE_URL"; then
    SERVICE_WAS_RUNNING_BEFORE=true
fi

# --- 4. Stop old service, swap publish, replace launcher --------------------
if [ "$NO_START" = false ] && { [ "$NEEDS_BUILD" = true ] || [ "$PORT_MIGRATED" = true ]; }; then
    if ! managed_dotnet_pids; then
        die "cannot enumerate dotnet processes before publish swap: $MANAGED_PIDS_ERROR"
    fi
    SERVICE_TOUCHED=true
    log "stopping existing managed service before publish swap ..."
    SERVICE_STOPPED_FOR_SWAP=true
    STOP_ARGS=("--stop" "--port" "$PORT")
    if [ "$PORT_MIGRATED" = true ] && [ -n "$PREVIOUS_PORT" ]; then STOP_ARGS+=("--previous-port" "$PREVIOUS_PORT"); fi
    if ! bash "$LAUNCHER_TMP" "${STOP_ARGS[@]}"; then
        rollback_install "failed to stop existing managed service before publish swap"
        die "failed to stop existing managed service before publish swap"
    fi
    if health_check_url "$BASE_URL"; then
        rollback_install "service still healthy after stop"
        die "service at $BASE_URL is still healthy after stop"
    fi
    if [ "$PORT_MIGRATED" = true ] && [ -n "$OLD_BASE_URL" ] && health_check_url "$OLD_BASE_URL"; then
        rollback_install "old port still healthy after stop"
        die "old service at $OLD_BASE_URL is still healthy after stop"
    fi
fi

if $NEEDS_BUILD; then
    log "swapping staged publish into $PUBLISH_DIR"
    if [ -e "$PUBLISH_DIR" ]; then
        HAD_PUBLISH=true
        PUBLISH_BACKUP="$(make_unique_path "${PUBLISH_DIR}.backup")" || die "cannot allocate publish backup path"
        if ! mv "$PUBLISH_DIR" "$PUBLISH_BACKUP"; then
            HAD_PUBLISH=false
            rollback_install "cannot move previous publish aside"
            die "cannot move previous publish aside: $PUBLISH_DIR"
        fi
    fi
    if ! mv "$PUBLISH_STAGE" "$PUBLISH_DIR"; then
        warn "cannot move staged publish into $PUBLISH_DIR"
        if $HAD_PUBLISH && [ -d "$PUBLISH_BACKUP" ] && [ ! -e "$PUBLISH_DIR" ]; then
            if mv "$PUBLISH_BACKUP" "$PUBLISH_DIR"; then PUBLISH_BACKUP=""; else warn "cannot restore previous publish from $PUBLISH_BACKUP"; fi
        fi
        rollback_install "cannot swap staged publish into $PUBLISH_DIR"
        die "cannot swap staged publish into $PUBLISH_DIR"
    fi
    PUBLISH_STAGE=""
    SWAPPED=true
    if [ ! -f "$PUBLISH_DLL" ]; then
        rollback_install "swapped publish is missing $PUBLISH_DLL"
        die "swapped publish is missing $PUBLISH_DLL"
    fi
    FINAL_PUBLISH_SHA256="$(sha256_file "$PUBLISH_DLL")" || { rollback_install "cannot hash swapped publish DLL"; die "cannot compute sha256 for swapped publish DLL"; }
    if [ "$FINAL_PUBLISH_SHA256" != "$STAGED_PUBLISH_SHA256" ]; then
        rollback_install "publish swap verification failed"
        die "publish swap verification failed: expected $STAGED_PUBLISH_SHA256 got $FINAL_PUBLISH_SHA256"
    fi
    PUBLISH_SHA256="$FINAL_PUBLISH_SHA256"
    log "swapped publish into $PUBLISH_DIR"
fi

if [ "$LAUNCHER_HAD_BEFORE" = true ]; then
    LAUNCHER_BACKUP="$(make_unique_path "$DATA_DIR/.launcher.backup")" || { rollback_install "cannot allocate launcher backup path"; die "cannot allocate launcher backup path"; }
    if ! cp -p "$LAUNCHER" "$LAUNCHER_BACKUP"; then
        LAUNCHER_BACKUP=""
        rollback_install "cannot back up existing launcher"
        die "cannot back up existing launcher: $LAUNCHER"
    fi
fi
if ! mv -f "$LAUNCHER_TMP" "$LAUNCHER"; then
    rollback_install "cannot write launcher"
    die "cannot write launcher: $LAUNCHER"
fi
LAUNCHER_TMP=""
LAUNCHER_REPLACED=true
ACTIVE_LAUNCHER="$LAUNCHER"
log "wrote launcher: $LAUNCHER"

# --- 5. Start or restart the service and verify health/version/readiness ----
STARTED_VALUE=false
if $NO_START; then
    log "service not started (--no-start)"
    if [ "$NEEDS_BUILD" = false ] && service_current_for_commit "$BASE_URL" "$HEAD_SHA" && managed_dotnet_pids && [ -n "$MANAGED_PIDS" ]; then
        STARTED_VALUE=true
    fi
else
    START_NEEDED=true
    if [ "$NEEDS_BUILD" = false ] && [ "$PORT_MIGRATED" = false ] && [ "$SERVICE_STOPPED_FOR_SWAP" = false ]; then
        if service_current_for_commit "$BASE_URL" "$HEAD_SHA" && managed_dotnet_pids && [ -n "$MANAGED_PIDS" ]; then
            log "service already healthy and matches $HEAD_SHA; skipping restart"
            START_NEEDED=false
        fi
    fi
    if $START_NEEDED; then
        SERVICE_TOUCHED=true
        SERVICE_STARTED=true
        log "restarting host-native service ..."
        LAUNCHER_RC=0
        LAUNCHER_ARGS=("--restart" "--port" "$PORT" "--expected-commit" "$HEAD_SHA")
        if [ "$PORT_MIGRATED" = true ] && [ -n "$PREVIOUS_PORT" ]; then LAUNCHER_ARGS+=("--previous-port" "$PREVIOUS_PORT"); fi
        bash "$LAUNCHER" "${LAUNCHER_ARGS[@]}" || LAUNCHER_RC=$?
        if [ "$LAUNCHER_RC" -ne 0 ]; then
            rollback_install "service restart failed (launcher exit $LAUNCHER_RC)"
            die "service did not become healthy after restart (launcher exit $LAUNCHER_RC). See $DATA_DIR/server.err.log"
        fi
        if ! service_current_for_commit "$BASE_URL" "$HEAD_SHA"; then
            rollback_install "service verification failed"
            die "service at $BASE_URL failed health/readiness/version verification for $HEAD_SHA"
        fi
        if ! managed_dotnet_pids; then
            rollback_install "managed process enumeration failed after start: $MANAGED_PIDS_ERROR"
            die "cannot enumerate managed dotnet processes after start: $MANAGED_PIDS_ERROR"
        fi
        if [ -z "$MANAGED_PIDS" ]; then
            rollback_install "service reported ready but no managed process was found"
            die "service reported ready at $BASE_URL but no managed dotnet process was found for $PUBLISH_DLL"
        fi
        if [ "$PORT_MIGRATED" = true ] && [ -n "$OLD_BASE_URL" ] && health_check_url "$OLD_BASE_URL"; then
            rollback_install "old port still healthy"
            die "previous service port $PREVIOUS_PORT is still healthy at $OLD_BASE_URL after migration"
        fi
        log "service verified (health, readiness, version $HEAD_SHA)"
    fi
    STARTED_VALUE=true
fi

# --- 6. Write the install marker atomically only after success --------------
INSTALLED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
STARTED_AT_VALUE=""
if [ "$NO_START" = false ]; then
    if [ "$NEEDS_BUILD" = false ] && [ -n "$PREVIOUS_STARTED_AT" ]; then
        STARTED_AT_VALUE="$PREVIOUS_STARTED_AT"
    else
        STARTED_AT_VALUE="$INSTALLED_AT"
    fi
fi
STARTED_AT_JSON=null
if [ -n "$STARTED_AT_VALUE" ]; then
    case "$STARTED_AT_VALUE" in *'"'*|*'\'*) die "invalid startedAt value" ;; esac
    STARTED_AT_JSON="\"$STARTED_AT_VALUE\""
fi

write_marker() {
    local tmp
    tmp="$(make_temp_file "$MARKER")" || { warn "cannot create temp install marker for $MARKER"; return 1; }
    MARKER_TMP="$tmp"
    if ! cat > "$MARKER_TMP" <<EOF
{
  "id": "opendeepwiki-agent",
  "repo": "$REPO_URL",
  "ref": "$REF",
  "commit": "$HEAD_SHA",
  "builtCommit": "$BUILT_COMMIT",
  "patchSha256": "$PATCH_SHA256",
  "builtPatchSha256": "$BUILT_PATCH_SHA256",
  "sourceDigest": "$SOURCE_SHA256",
  "publishSha256": "$PUBLISH_SHA256",
  "builtAt": "$BUILT_AT",
  "installedAt": "$INSTALLED_AT",
  "started": $STARTED_VALUE,
  "startedAt": $STARTED_AT_JSON,
  "noStart": $NO_START,
  "port": $PORT,
  "mcpUrl": "$BASE_URL/api/mcp",
  "providers": ["OpenCodeCli"]
}
EOF
    then
        warn "cannot write temp install marker $MARKER_TMP"
        return 1
    fi
    if ! mv -f "$MARKER_TMP" "$MARKER"; then
        warn "cannot replace install marker $MARKER"
        return 1
    fi
    MARKER_TMP=""
    return 0
}

if ! write_marker; then
    rollback_install "install marker write failed"
    die "cannot write install marker $MARKER"
fi
log "wrote install marker: $MARKER"

if [ -n "$LAUNCHER_BACKUP" ] && [ -e "$LAUNCHER_BACKUP" ]; then
    rm -f "$LAUNCHER_BACKUP" || warn "cannot remove launcher backup $LAUNCHER_BACKUP"
    LAUNCHER_BACKUP=""
fi
if [ -n "$PUBLISH_BACKUP" ] && [ -d "$PUBLISH_BACKUP" ]; then
    if remove_tree "$PUBLISH_BACKUP"; then
        PUBLISH_BACKUP=""
    else
        warn "cannot remove previous publish backup $PUBLISH_BACKUP"
    fi
fi

log "OK"
cat <<EOF

Next:
  Health : $BASE_URL/health
  Ready  : $BASE_URL/ready
  MCP    : $BASE_URL/api/mcp   (repo-scoped: /api/mcp/{owner}/{repo})
  Start  : bash "$LAUNCHER"
  Global : opencode.jsonc mcp.opendeepwiki-agent -> http://127.0.0.1:$PORT/api/mcp (auto-start plugin: opendeepwiki-agent-autostart.js)
  Apply  : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config
  Verify : ./scripts/deploy-all.sh --only opendeepwiki-agent,mirror-plugins,global-config --verify
EOF
