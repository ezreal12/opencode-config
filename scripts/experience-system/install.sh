#!/usr/bin/env bash
# Minimal experience system installer (Linux/macOS counterpart of install.ps1).
#
# Copies the exp-system-agent profile and the experience plugin to
# ~/.config/opencode, creates the one global database directory, starts the
# service, and prints the /health JSON.
#
# This script does not modify any other agent. Verifier-Sisyphus,
# OpenCode-Builder, Verifier-Worker, Verifier-Team-Member, and every other
# profile stay untouched.
#
# Options:
#   --config-dir DIR   config directory (default: ~/.config/opencode)
#   --host NAME        service bind host (default: 127.0.0.1)
#   --port N           service port (default: 18791)
#   --python EXE       python executable (default: python3)
#   --timeout N        health wait seconds (default: 180)
#   -h, --help         show this help

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

CONFIG_DIR=""
HOST_NAME="127.0.0.1"
PORT="18791"
PYTHON_EXE="python3"
TIMEOUT_SECONDS="180"

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --config-dir) shift; CONFIG_DIR="${1:-}" ;;
    --host) shift; HOST_NAME="${1:-}" ;;
    --port) shift; PORT="${1:-}" ;;
    --python) shift; PYTHON_EXE="${1:-}" ;;
    --timeout) shift; TIMEOUT_SECONDS="${1:-}" ;;
    -h|--help) usage; exit 0 ;;
    *) printf 'install.sh: unknown argument: %s\n' "$1" >&2; usage >&2; exit 1 ;;
  esac
  shift
done

fail() {
  printf 'install.sh: %s\n' "$*" >&2
  exit 1
}

SERVICE_PATH="$SCRIPT_DIR/service.py"
[ -f "$SERVICE_PATH" ] || fail "service.py not found: $SERVICE_PATH"

if [ -z "$CONFIG_DIR" ]; then
  [ -n "${HOME:-}" ] || fail "cannot resolve home directory"
  CONFIG_DIR="$HOME/.config/opencode"
fi

# --- 1. Copy the agent profile ---------------------------------------------
AGENT_SOURCE="$REPO_ROOT/.opencode/agents/exp-system-agent.md"
[ -f "$AGENT_SOURCE" ] || fail "agent profile not found: $AGENT_SOURCE"
mkdir -p "$CONFIG_DIR/agents"
cp -f "$AGENT_SOURCE" "$CONFIG_DIR/agents/exp-system-agent.md"
printf '%s\n' "copied agent: exp-system-agent.md"

# --- 2. Copy the experience plugin -----------------------------------------
PLUGIN_SOURCE=""
for candidate in \
  "$REPO_ROOT/.opencode/plugins/experience-system.js" \
  "$REPO_ROOT/.opencode/plugins/exp-system.js" \
  "$REPO_ROOT/.opencode/plugins/exp_agent.js" \
  "$SCRIPT_DIR/plugin/experience-system.js"; do
  if [ -f "$candidate" ]; then PLUGIN_SOURCE="$candidate"; break; fi
done

if [ -z "$PLUGIN_SOURCE" ] && [ -d "$REPO_ROOT/.opencode/plugins" ]; then
  found=()
  while IFS= read -r f; do
    found+=("$f")
  done < <(find "$REPO_ROOT/.opencode/plugins" -maxdepth 1 -type f -name 'exp*.js' ! -name 'exp-toolgate.js')
  if [ "${#found[@]}" -eq 1 ]; then PLUGIN_SOURCE="${found[0]}"; fi
fi

if [ -z "$PLUGIN_SOURCE" ]; then
  fail "experience plugin not found. Expected one of: $REPO_ROOT/.opencode/plugins/experience-system.js"
fi

PLUGIN_TARGET_DIR="$CONFIG_DIR/plugins"
mkdir -p "$PLUGIN_TARGET_DIR"
PLUGIN_BASE="$(basename "$PLUGIN_SOURCE")"
cp -f "$PLUGIN_SOURCE" "$PLUGIN_TARGET_DIR/$PLUGIN_BASE"
printf '%s\n' "copied plugin: $PLUGIN_BASE"

# Copy the plugin module directory when the entry point imports one.
PLUGIN_MODULE_NAME="${PLUGIN_BASE%.js}"
PLUGIN_MODULE_DIR="$(dirname "$PLUGIN_SOURCE")/$PLUGIN_MODULE_NAME"
if [ -d "$PLUGIN_MODULE_DIR" ]; then
  rm -rf "$PLUGIN_TARGET_DIR/$PLUGIN_MODULE_NAME"
  cp -R "$PLUGIN_MODULE_DIR" "$PLUGIN_TARGET_DIR/$PLUGIN_MODULE_NAME"
  printf '%s\n' "copied plugin modules: $PLUGIN_MODULE_NAME"
fi

# --- 2b. Copy the service bundle -----------------------------------------
# exp_recover (plugin tool) starts service.py from the OpenCode config
# directory, so this works from every project, not only this repo checkout.
SERVICE_BUNDLE_DIR="$CONFIG_DIR/experience-service"
mkdir -p "$SERVICE_BUNDLE_DIR"
for name in service.py mmr.py rerank.py selection.py; do
  if [ -f "$SCRIPT_DIR/$name" ]; then
    cp -f "$SCRIPT_DIR/$name" "$SERVICE_BUNDLE_DIR/$name"
  fi
done
printf '%s\n' "copied service bundle: $SERVICE_BUNDLE_DIR"

# --- 3. Create the global database directory -------------------------------
DB_DIR="$HOME/.local/share/opencode/experience"
mkdir -p "$DB_DIR"
DB_PATH="$DB_DIR/experience.db"
printf '%s\n' "global db: $DB_PATH"

# --- 4. Start the service and print health ---------------------------------
BASE_URL="http://$HOST_NAME:$PORT"

get_health() {
  curl -fsS -m 3 "$BASE_URL/health" 2>/dev/null || true
}

# JSON boolean probe without jq: "ready":true / "ok":true (whitespace tolerant)
json_true() { # text key
  printf '%s' "$1" | grep -Eq "\"$2\"[[:space:]]*:[[:space:]]*true"
}

existing="$(get_health || true)"
if [ -n "$existing" ] && json_true "$existing" ok; then
  printf '%s\n' "service already healthy"
  printf '%s\n' "$existing"
  exit 0
fi

OUT_LOG="$DB_DIR/service.out.log"
ERR_LOG="$DB_DIR/service.err.log"
PID_FILE="$DB_DIR/service.pid"

if [ ! -f "$SERVICE_PATH" ]; then
  fail "service script missing: $SERVICE_PATH"
fi

nohup "$PYTHON_EXE" "$SERVICE_PATH" --host "$HOST_NAME" --port "$PORT" --db "$DB_PATH" --warm-rerank \
  </dev/null >"$OUT_LOG" 2>"$ERR_LOG" &
service_pid=$!
printf '%s' "$service_pid" > "$PID_FILE"
printf '%s\n' "started service pid=$service_pid"

deadline=$(( $(date +%s) + TIMEOUT_SECONDS ))
health=""
while [ "$(date +%s)" -lt "$deadline" ]; do
  sleep 1
  if ! kill -0 "$service_pid" 2>/dev/null; then
    tail_out="$(tail -n 20 "$ERR_LOG" 2>/dev/null | paste -sd '|' - || true)"
    fail "service exited before health check: $tail_out"
  fi
  health="$(get_health || true)"
  if [ -n "$health" ]; then break; fi
done

if [ -z "$health" ]; then
  fail "health check timed out after ${TIMEOUT_SECONDS} s. See $ERR_LOG"
fi

# Readiness gate: the service warms the embedding model (and the optional
# cross-encoder) before /health answers, so `ready` must be true. If an older
# service answered first, ask for an explicit warmup and check again.
if ! json_true "$health" ready; then
  curl -fsS -m "$TIMEOUT_SECONDS" "$BASE_URL/warmup" >/dev/null 2>&1 || true
  health="$(get_health || true)"
fi
if [ -z "$health" ] || ! json_true "$health" ready; then
  fail "service is not ready (model warmup did not complete). See $ERR_LOG"
fi

printf '%s\n' "$health"
exit 0
