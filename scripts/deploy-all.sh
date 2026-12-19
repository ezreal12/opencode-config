#!/usr/bin/env bash
# scripts/deploy-all.sh
# Linux/macOS counterpart of scripts/deploy-all.ps1.
#
# Reads the same registry (scripts/deploy/manifest.json) and does the same
# three things: run every selected feature, copy mirror trees, then verify that
# every declared destination exists. A feature that is not in the manifest is
# not deployed, and a declared destination that is missing after the run is
# reported as FAIL.
#
# Usage:
#   ./scripts/deploy-all.sh                     # all tiers, then verify
#   ./scripts/deploy-all.sh --tier assets       # repo file sync only
#   ./scripts/deploy-all.sh --only experience-system,mirror-skills
#   ./scripts/deploy-all.sh --skip opencode-fork
#   ./scripts/deploy-all.sh --dry-run
#   ./scripts/deploy-all.sh --verify
#   ./scripts/deploy-all.sh --include-optional
#   ./scripts/deploy-all.sh --json
#
# Requires: jq. Runners run their `runner.sh`; if a feature has no .sh runner
# but has a .ps1 and pwsh is installed, pwsh is used. Otherwise the feature is
# SKIPped (never silently PASSed).
#
# Exit: 0 when every required feature verifies, 1 otherwise.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
MANIFEST="$SCRIPT_DIR/deploy/manifest.json"
REPORT_DIR="$REPO_ROOT/.opencode/state/deploy"
REPORT="$REPORT_DIR/last-report.json"
TS="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT

die() { printf 'FATAL: %s\n' "$*" >&2; exit 1; }
command -v jq >/dev/null 2>&1 || die "jq is required"
[ -f "$MANIFEST" ] || die "manifest not found: $MANIFEST"

usage() {
  sed -n '3,28p' "$0" | sed 's/^# \{0,1\}//'
}

MODE=apply
DRY=0; VERIFY=0; OPTIONAL=0; JSONOUT=0
TIERS=(); ONLY=(); SKIPS=()

while [ $# -gt 0 ]; do
  case "$1" in
    --tier) shift; IFS=',' read -r -a _t <<< "${1:-}"; TIERS+=("${_t[@]}") ;;
    --only) shift; IFS=',' read -r -a _o <<< "${1:-}"; ONLY+=("${_o[@]}") ;;
    --skip) shift; IFS=',' read -r -a _s <<< "${1:-}"; SKIPS+=("${_s[@]}") ;;
    --dry-run) DRY=1 ;;
    --verify) VERIFY=1 ;;
    --include-optional) OPTIONAL=1 ;;
    --json) JSONOUT=1 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1" ;;
  esac
  shift
done
[ "$VERIFY" = 1 ] && MODE=verify
[ "$DRY" = 1 ] && [ "$VERIFY" = 0 ] && MODE=dry

in_array() {
  local needle="$1"; shift
  local x
  for x in "$@"; do [ "$x" = "$needle" ] && return 0; done
  return 1
}

feat_field() { # id, jq path
  jq -r --arg id "$1" ".features[] | select(.id==\$id) | $2 // empty" "$MANIFEST"
}

# ---------------------------------------------------------------- selection
mapfile -t ALL_IDS < <(jq -r '.features[].id' "$MANIFEST")
SELECTED=()
for id in "${ALL_IDS[@]}"; do
  tier="$(feat_field "$id" '.tier')"
  opt="$(feat_field "$id" '.optional')"
  reqp="$(feat_field "$id" '.requiresParams')"
  if [ "${#ONLY[@]}" -gt 0 ]; then
    in_array "$id" "${ONLY[@]}" || continue
  else
    if [ "${#TIERS[@]}" -gt 0 ] && ! in_array all "${TIERS[@]}"; then
      in_array "$tier" "${TIERS[@]}" || continue
    fi
    if [ "$opt" = "true" ] && [ "$OPTIONAL" = 0 ]; then continue; fi
    if [ "$reqp" = "true" ] && [ "$OPTIONAL" = 0 ]; then continue; fi
  fi
  in_array "$id" "${SKIPS[@]}" && continue
  SELECTED+=("$id")
done

if [ "${#SELECTED[@]}" -eq 0 ]; then
  die "selection is empty (check --tier/--only/--skip); refusing to report success for zero features"
fi

[ "$JSONOUT" = 1 ] || {
  printf '\n==================================================\n'
  printf '  deploy-all (%s)  features=%s  repo=%s\n' "$MODE" "${#SELECTED[@]}" "$REPO_ROOT"
  printf '==================================================\n\n'
}

# ---------------------------------------------------------------- helpers
RES_STATUS=""; RES_DETAIL=""; RES_MISSING=()

reset_result() { RES_STATUS="PASS"; RES_DETAIL=""; RES_MISSING=(); }

is_excluded() {
  local rel="$1"; shift
  local p seg pre
  for p in "$@"; do
    [ -z "$p" ] && continue
    if [[ "$p" == '**/'*'/**' ]]; then
      seg="${p#\*\*/}"; seg="${seg%/\*\*}"
      [[ "$rel" == "$seg" || "$rel" == "$seg"/* || "$rel" == */"$seg"/* ]] && return 0
      continue
    fi
    if [[ "$p" == *'/**' ]]; then
      pre="${p%/\*\*}"
      [[ "$rel" == "$pre" || "$rel" == "$pre"/* ]] && return 0
      continue
    fi
    [[ "$rel" == "$p" ]] && return 0
    [[ "${rel##*/}" == "$p" ]] && return 0
  done
  return 1
}

check_provide() {
  local path="$1" kind="$2"
  case "$path" in "~"*) path="$HOME${path#\~}" ;; esac
  if [[ "$path" == *'*'* || "$path" == *'?'* ]]; then
    compgen -G "$path" >/dev/null 2>&1 && return 0
    return 1
  fi
  if [ "$kind" = "dir" ]; then
    path="${path%/}"
    [ -d "$path" ]
    return $?
  fi
  [ -f "$path" ]
}

check_command_sh() { # command, expect, timeout
  local cmd="$1" expect="${2:-0}" tmo="${3:-120}"
  if command -v timeout >/dev/null 2>&1; then
    timeout "$tmo" bash -c "$cmd" </dev/null >/dev/null 2>&1
  else
    bash -c "$cmd" </dev/null >/dev/null 2>&1
  fi
  [ "$?" -eq "$expect" ]
}

mirror_feature() {
  local id="$1"
  local src dst
  src="$(feat_field "$id" '.mirror.source')"
  dst="$(feat_field "$id" '.mirror.dest')"
  case "$dst" in "~"*) dst="$HOME${dst#\~}" ;; esac
  local src_abs="$REPO_ROOT/$src"

  local -a ex=() inc=()
  mapfile -t ex < <(jq -r --arg id "$id" '.features[]|select(.id==$id)|.mirror.exclude[]?' "$MANIFEST")
  mapfile -t inc < <(jq -r --arg id "$id" '.features[]|select(.id==$id)|.mirror.include[]?' "$MANIFEST")

  if [ ! -d "$src_abs" ]; then
    RES_STATUS="FAIL"; RES_DETAIL="source missing: $src_abs"
    return
  fi

  local missing=0 differs=0 copied=0 total=0
  local f rel target first
  while IFS= read -r -d '' f; do
    rel="${f#"$src_abs"/}"
    is_excluded "$rel" "${ex[@]}" && continue
    if [ "${#inc[@]}" -gt 0 ]; then
      first="${rel%%/*}"
      in_array "$first" "${inc[@]}" || continue
    fi
    total=$((total + 1))
    target="$dst/$rel"
    if [ ! -f "$target" ]; then
      missing=$((missing + 1)); RES_MISSING+=("$rel")
      if [ "$DRY" = 0 ] && [ "$MODE" != "verify" ]; then
        mkdir -p "$(dirname "$target")" || { RES_STATUS="FAIL"; RES_DETAIL="mkdir failed: $target"; return; }
        cp -f "$f" "$target" || { RES_STATUS="FAIL"; RES_DETAIL="copy failed: $target"; return; }
        copied=$((copied + 1))
      fi
      continue
    fi
    if ! cmp -s "$f" "$target"; then
      differs=$((differs + 1))
      if [ "$DRY" = 0 ] && [ "$MODE" != "verify" ]; then
        cp -f "$f" "$target" || { RES_STATUS="FAIL"; RES_DETAIL="copy failed: $target"; return; }
        copied=$((copied + 1))
      fi
    fi
  done < <(find "$src_abs" -type f -print0)

  if [ "$MODE" = "verify" ] || [ "$DRY" = 1 ]; then
    RES_DETAIL="$missing missing, $differs differ, $total tracked"
    [ "$missing" -gt 0 ] || [ "$differs" -gt 0 ] && RES_STATUS="$([ "$DRY" = 1 ] && echo PLAN || echo FAIL)"
  else
    RES_DETAIL="synced $copied of $total file(s)"
  fi
}

run_runner() {
  local id="$1"
  local ps1 sh tmo
  ps1="$(feat_field "$id" '.runner.ps1')"
  sh="$(feat_field "$id" '.runner.sh')"
  tmo="$(feat_field "$id" '.runner.timeoutSec')"; tmo="${tmo:-1800}"

  local -a bins=()
  mapfile -t bins < <(jq -r --arg id "$id" '.features[]|select(.id==$id)|(.requires.binsSh // .requires.bins // [])[]?' "$MANIFEST")
  local b
  for b in "${bins[@]}"; do
    if ! command -v "$b" >/dev/null 2>&1; then
      # Linux/macOS usually exposes only python3; the manifest lists the
      # Windows command name (python). Accept python3 for python.
      if [ "$b" = "python" ] && command -v python3 >/dev/null 2>&1; then continue; fi
      RES_STATUS="SKIP"; RES_DETAIL="missing prerequisite: $b"
      return
    fi
  done

  if [ "$DRY" = 1 ]; then
    RES_STATUS="PLAN"; RES_DETAIL="${sh:-$ps1}"
    return
  fi

  local out err rc
  out="$(mktemp)"; err="$(mktemp)"
  if [ -n "$sh" ] && [ -f "$REPO_ROOT/$sh" ]; then
    if command -v timeout >/dev/null 2>&1; then
      timeout "$tmo" bash "$REPO_ROOT/$sh" </dev/null >"$out" 2>"$err"; rc=$?
    else
      bash "$REPO_ROOT/$sh" </dev/null >"$out" 2>"$err"; rc=$?
    fi
  elif [ -n "$ps1" ] && [ -f "$REPO_ROOT/$ps1" ] && command -v pwsh >/dev/null 2>&1; then
    if command -v timeout >/dev/null 2>&1; then
      timeout "$tmo" pwsh -NoProfile -File "$REPO_ROOT/$ps1" </dev/null >"$out" 2>"$err"; rc=$?
    else
      pwsh -NoProfile -File "$REPO_ROOT/$ps1" </dev/null >"$out" 2>"$err"; rc=$?
    fi
  else
    rm -f "$out" "$err"
    RES_STATUS="SKIP"; RES_DETAIL="no sh runner and pwsh unavailable"
    return
  fi
  if [ "$rc" -eq 124 ]; then
    RES_DETAIL="timeout after ${tmo}s"
  elif [ "$rc" -ne 0 ]; then
    RES_DETAIL="exit $rc: $(tail -n 4 "$err" 2>/dev/null | tr '\n' ' ' | tr -s ' ')"
  else
    RES_DETAIL="exit 0"
  fi
  [ "$rc" -eq 0 ] && RES_STATUS="PASS" || RES_STATUS="FAIL"
  rm -f "$out" "$err"
}

verify_feature() {
  local id="$1" kind="$2"
  RES_STATUS="PASS"; RES_DETAIL=""; RES_MISSING=()

  local -a paths=() kinds=()
  mapfile -t paths < <(jq -r --arg id "$id" '.features[]|select(.id==$id)|.provides[]?|(.shPath // .path)' "$MANIFEST")
  mapfile -t kinds < <(jq -r --arg id "$id" '.features[]|select(.id==$id)|.provides[]?.kind // "file"' "$MANIFEST")
  local i
  for i in "${!paths[@]}"; do
    local p="${paths[$i]}" k="${kinds[$i]:-file}"
    if ! check_provide "$p" "$k"; then
      RES_MISSING+=("$p")
    fi
  done

  local vcmd expect
  vcmd="$(feat_field "$id" '.verifyCommand.sh')"
  if [ -z "$vcmd" ]; then vcmd="$(feat_field "$id" '.verifyCommand.ps1')"; fi
  if [ -n "$vcmd" ]; then
    expect="$(feat_field "$id" '.verifyCommand.expectExit')"; expect="${expect:-0}"
    if ! check_command_sh "$vcmd" "$expect" 120; then
      RES_MISSING+=("verifyCommand: exit != $expect")
    fi
  fi

  if [ "$MODE" = "verify" ]; then
    local rcmd sev
    rcmd="$(feat_field "$id" '.runtimeCheck.sh')"
    if [ -z "$rcmd" ]; then rcmd="$(feat_field "$id" '.runtimeCheck.ps1')"; fi
    if [ -n "$rcmd" ]; then
      sev="$(feat_field "$id" '.runtimeCheck.severity')"
      if ! check_command_sh "$rcmd" 0 30; then
        if [ "$sev" = "warn" ]; then
          WARNINGS+=("$id: runtime check failed")
        else
          RES_MISSING+=("runtime check failed")
        fi
      fi
    fi
  fi

  if [ "${#RES_MISSING[@]}" -gt 0 ]; then RES_STATUS="FAIL"; fi
  RES_DETAIL="${#RES_MISSING[@]} required item(s) missing"
}

record() {
  local id="$1" tier="$2" kind="$3"
  local miss=""
  if [ "${#RES_MISSING[@]}" -gt 0 ]; then
    miss="$(IFS=';'; printf '%s' "${RES_MISSING[*]}")"
  fi
  printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$id" "$tier" "$kind" "$RES_STATUS" "$RES_DETAIL" "$miss" >> "$TMP"
  [ "$JSONOUT" = 1 ] && return
  case "$RES_STATUS" in
    PASS) printf '    PASS: %s\n' "$RES_DETAIL" ;;
    PLAN) printf '    PLAN: %s\n' "$RES_DETAIL" ;;
    SKIP) printf '    SKIP: %s\n' "$RES_DETAIL" ;;
    *)    printf '    FAIL: %s\n' "$RES_DETAIL" ;;
  esac
  if [ "${#RES_MISSING[@]}" -gt 0 ]; then
    local shown=("${RES_MISSING[@]:0:10}")
    printf '      missing: %s\n' "$(IFS=', '; echo "${shown[*]}")"
    [ "${#RES_MISSING[@]}" -gt 10 ] && printf '      ... and %s more\n' "$(( ${#RES_MISSING[@]} - 10 ))"
  fi
}

# ---------------------------------------------------------------- main loop
WARNINGS=()
for id in "${SELECTED[@]}"; do
  tier="$(feat_field "$id" '.tier')"
  kind="$(feat_field "$id" '.kind')"
  purpose="$(feat_field "$id" '.purpose')"
  [ "$JSONOUT" = 1 ] || printf -- '--- [%s] %s (%s) :: %s\n' "$tier" "$id" "$kind" "$purpose"

  if [ "$kind" = "mirror" ]; then
    reset_result
    if [ "$MODE" = "verify" ] || [ "$MODE" = "dry" ]; then
      mirror_feature "$id"
    else
      mirror_feature "$id"
    fi
  else
    if [ "$MODE" = "apply" ]; then
      run_runner "$id"
      run_status="$RES_STATUS"; run_detail="$RES_DETAIL"
      [ "$JSONOUT" = 1 ] || printf '    run: %s %s\n' "$run_status" "$run_detail"
      RES_STATUS="PASS"; RES_DETAIL=""; RES_MISSING=()
      verify_feature "$id" "$kind"
      RES_DETAIL="run=$run_status; verify=$RES_DETAIL"
      [ "$run_status" = "FAIL" ] && RES_STATUS="FAIL"
    else
      reset_result
      verify_feature "$id" "$kind"
    fi
  fi
  record "$id" "$tier" "$kind"
done

# ---------------------------------------------------------------- report
mkdir -p "$REPORT_DIR"
jq -Rn \
  --arg ts "$TS" --arg mode "$MODE" --arg repo "$REPO_ROOT" --arg manifest "$MANIFEST" '
  [ inputs | split("\t") |
    { id: .[0], tier: .[1], kind: .[2], status: .[3], detail: .[4],
      missing: (if (.[5] // "") == "" then [] else (.[5] | split(";")) end) } ] as $f |
  { timestamp: $ts, mode: $mode, repoRoot: $repo, manifest: $manifest,
    summary: { total: ($f|length),
               pass: ($f|map(select(.status=="PASS"))|length),
               fail: ($f|map(select(.status=="FAIL"))|length),
               skip: ($f|map(select(.status=="SKIP" or .status=="PLAN"))|length) },
    features: $f }
' < "$TMP" > "$REPORT"

PASS_N="$(jq -r '.summary.pass' "$REPORT")"
FAIL_N="$(jq -r '.summary.fail' "$REPORT")"
SKIP_N="$(jq -r '.summary.skip' "$REPORT")"

if [ "$JSONOUT" = 1 ]; then
  cat "$REPORT"
else
  printf '\n==================================================\n'
  printf '  SUMMARY  PASS=%s  FAIL=%s  SKIP/PLAN=%s  (total %s)\n' "$PASS_N" "$FAIL_N" "$SKIP_N" "${#SELECTED[@]}"
  printf '  report: %s\n' "$REPORT"
  printf '==================================================\n'
  if [ "$FAIL_N" -gt 0 ]; then
    printf '\n  Incomplete deployment. Gaps:\n'
    jq -r '.features[] | select(.status=="FAIL") | "    [\(.id)/\(.tier)] \(.missing|join(", "))"' "$REPORT"
    printf '\n  Do not report the install/update as complete while FAIL > 0.\n'
  else
    printf '\n  Every declared destination is present.\n'
    printf '  Restart the OpenCode TUI to load new agents, plugins and skills.\n'
  fi
fi

[ "$FAIL_N" -gt 0 ] && exit 1
exit 0
