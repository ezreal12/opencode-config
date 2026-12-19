#!/usr/bin/env bash
# scripts/install-omo.sh
# oh-my-openagent 설치 스크립트 (Linux/Ubuntu 포트, install-omo.ps1 대응)
#
# 용도: oh-my-openagent v5.1.10 을 opencode plugin 으로 설치 + 프로젝트 정책 동기화.
# - OpenCode >= 1.4.0 필요
# - Bun >= 1.4.0 필요
# - MINIMAX_API_KEY 는 선택 사항 (2026-11 정책 변경: OpenCode Go 구독 사용)
# - tmux 는 선택 (Team Mode tmux_visualization 용). 미설치 시 경고만 출력.
# - Windows 의 HKCU 사용자 환경변수 설정은 Linux 에서 자동화하지 않고 수동 단계로 안내한다.
#
# 멱등: 여러 번 실행해도 안전 (installer 자체가 idempotent).

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 source 하는 common.sh 의 log_* 함수가 사용
SCRIPT_TAG="install-omo"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

EXPECTED_VERSION="5.1.10"
SKIP_INSTALL=false
LOG_FILE="${TMPDIR:-/tmp}/install-omo-$(date +%Y%m%d-%H%M%S).log"

show_help() {
    cat <<'EOF'
사용법: install-omo.sh [--skip-install] [--dry-run] [--verbose] [-h|--help]

  --skip-install  npm 설치 단계를 건너뛰고 doctor 검증만 실행 (PowerShell -SkipInstall)
  --dry-run       npm install / bunx doctor 를 실행하지 않고 출력만 함
  --verbose       상세 로그를 LOG_FILE 에 기록 (PowerShell -VerboseOutput)
  -h, --help      도움말

필수: bun >= 1.4.0, opencode >= 1.4.0 (MINIMAX_API_KEY 는 선택)
강제 재설치: OPENCODE_FORCE_REINSTALL=1
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --skip-install) SKIP_INSTALL=true; shift ;;
        --dry-run) DRY_RUN=true; shift ;;
        --verbose) VERBOSE=true; shift ;;
        -h|--help) show_help; exit 0 ;;
        *) log_err "알 수 없는 옵션: $1"; show_help >&2; exit 2 ;;
    esac
done

# 단계 로그 (verbose 면 LOG_FILE 에도 기록)
step() {
    log_info "$*"
    if [[ "$VERBOSE" == true ]]; then
        printf '[%s] %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
    fi
}

# 오류 로그 (항상 LOG_FILE 에 기록)
err_step() {
    log_err "$*"
    printf '[%s] ERROR: %s\n' "$(date -Iseconds)" "$*" >>"$LOG_FILE"
}

# ── 1. 사전 검증 ────────────────────────────────────────────────────
step "사전 검증 시작"

# Bun 확인 (1.4.0 이상)
if ! command -v bun >/dev/null 2>&1; then
    err_step "Bun 미설치. 설치(공식 설치 스크립트, 수동 실행): curl -fsSL https://bun.sh/install | bash"
    exit 1
fi
BUN_OUT="$(timeout 20 bun --version </dev/null 2>&1 | strip_ansi)" || {
    err_step "bun 명령 실행 실패. 설치: curl -fsSL https://bun.sh/install | bash"
    exit 1
}
BUN_VER="$(first_semver "$BUN_OUT")"
if [[ -z "$BUN_VER" ]]; then
    err_step "Bun 버전 파싱 실패: '$BUN_OUT'"
    exit 1
fi
step "  Bun: $BUN_VER"
if ! version_gte "$BUN_VER" "1.4.0"; then
    err_step "Bun >= 1.4.0 필요. 현재: $BUN_VER. (https://bun.sh)"
    exit 1
fi

# OpenCode 확인 (1.4.0 이상)
if ! command -v opencode >/dev/null 2>&1; then
    err_step "OpenCode 미설치. 설치: https://opencode.ai/docs"
    exit 1
fi
OC_OUT="$(timeout 20 opencode --version </dev/null 2>&1 | strip_ansi)" || {
    err_step "opencode 명령 실행 실패. 설치: https://opencode.ai/docs"
    exit 1
}
step "  OpenCode: $OC_OUT"
OC_CLEAN="$(first_semver "$OC_OUT")"
if [[ -n "$OC_CLEAN" ]] && ! version_gte "$OC_CLEAN" "1.4.0"; then
    err_step "OpenCode >= 1.4.0 필요. 현재: $OC_OUT"
    err_step "설치: https://opencode.ai/docs"
    exit 1
fi

# tmux 확인 (Team Mode tmux_visualization 용, 선택 사항)
step "tmux 확인 (Team Mode tmux_visualization 용)"
if command -v tmux >/dev/null 2>&1; then
    TMUX_VER="$(timeout 10 tmux -V </dev/null 2>&1 || true)"
    step "  tmux: $TMUX_VER ($(command -v tmux))"
else
    log_warn "tmux 미설치. team_mode.tmux_visualization=true 여도 pane 시각화는 텍스트 fallback 으로 동작."
    log_warn "  설치 (수동, sudo 필요): sudo apt install -y tmux"
fi

# MINIMAX_API_KEY 는 2026-11 정책 변경으로 더 이상 필수가 아니다 (OpenCode Go 구독 사용).
# 설치를 막지 않으며, 설정돼 있으면 길이만 보고한다 (값은 출력하지 않음).
if [[ -n "${MINIMAX_API_KEY:-}" ]]; then
    step "  MINIMAX_API_KEY: set (length ${#MINIMAX_API_KEY}, 선택 사항)"
else
    step "  MINIMAX_API_KEY: 미설정 (정책 변경으로 필수 아님. OpenCode Go 로그인 사용)"
fi

# persist_env <NAME> <VALUE> — 셸 프로파일에 export 를 멱등 추가 (Windows User 환경변수 대응).
# 같은 NAME 의 export 가 이미 있으면 덮어쓰지 않고 값만 비교해 알린다. DRY_RUN 이면 기록하지 않는다.
persist_env() {
    local name="$1" value="$2" profile
    case "${SHELL:-}" in
        */zsh) profile="${HOME}/.zshrc" ;;
        */bash) profile="${HOME}/.bashrc" ;;
        *) profile="${HOME}/.profile" ;;
    esac
    if [[ -f "$profile" ]] && grep -qE "^[[:space:]]*export ${name}=" "$profile"; then
        if grep -qE "^[[:space:]]*export ${name}=${value}[[:space:]]*$" "$profile"; then
            step "  [SKIP] ${profile} 에 이미 기록됨 (${name})"
        else
            warn_step "${profile} 에 ${name} 이 다른 값으로 이미 있음. 확인 후 수동 수정 필요."
        fi
    elif [[ "$DRY_RUN" == true ]]; then
        step "  DRY-RUN: ${profile} 에 export ${name}=${value} 기록 예정"
    else
        printf '\n# %s (install-omo.sh)\nexport %s=%s\n' "$name" "$name" "$value" >>"$profile"
        step "  ${profile} 에 기록 완료: export ${name}=${value}"
    fi
}

# OpenCode bash tool 기본 timeout (2시간). 장기 명령의 무한 hang 방지.
step "OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS=7200000 영구 설정 (bash hang 보호)"
persist_env OPENCODE_EXPERIMENTAL_BASH_DEFAULT_TIMEOUT_MS 7200000

# background subagent (run_in_background=true 에 필요)
step "OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS=true 영구 설정 (background subagent)"
persist_env OPENCODE_EXPERIMENTAL_BACKGROUND_SUBAGENTS true

# ── 2. oh-my-openagent disk install (멱등) ──────────────────────────
# bunx 는 ANSI 출력을 내므로 색상 비활성화 환경변수를 함께 설정한다.
# npm install -g 로 disk install 후 doctor 로 검증한다. 이미 같은 버전이면 설치를 건너뛴다.
GLOBAL_PKG_PATH="$(opencode_config_dir)/node_modules/oh-my-openagent/package.json"
GLOBAL_INSTALLED_VERSION=""
if [[ -f "$GLOBAL_PKG_PATH" ]]; then
    GLOBAL_INSTALLED_VERSION="$(python3 -I -c 'import json, sys
try:
    print(json.load(open(sys.argv[1], encoding="utf-8")).get("version", ""))
except Exception:
    pass' "$GLOBAL_PKG_PATH" 2>/dev/null || true)"
fi

if [[ "$GLOBAL_INSTALLED_VERSION" == "$EXPECTED_VERSION" && -z "${OPENCODE_FORCE_REINSTALL:-}" ]]; then
    step "  [SKIP] disk install 이미 $EXPECTED_VERSION (OPENCODE_FORCE_REINSTALL=1 로 강제 재설치)"
elif [[ "$SKIP_INSTALL" == false ]]; then
    step "oh-my-openagent@$EXPECTED_VERSION disk install 시작 (TUI 비활성, MiniMax-only)"
    export OMO_DISABLE_POSTHOG=1
    export OMO_SEND_ANONYMOUS_TELEMETRY=0
    export FORCE_NO_COLOR=1
    export NO_COLOR=1
    export CI=1
    if [[ "$DRY_RUN" == true ]]; then
        log_info "DRY-RUN: npm install -g oh-my-openagent@$EXPECTED_VERSION"
    else
        require_cmd npm "Node.js/npm 설치 후 재실행 (예: nvm install --lts 또는 sudo apt install npm)"
        rc=0
        timeout 900 npm install -g "oh-my-openagent@$EXPECTED_VERSION" </dev/null >>"$LOG_FILE" 2>&1 || rc=$?
        if (( rc != 0 )); then
            err_step "npm install 실패 (exit=$rc). 권한 문제(EACCES)면 npm prefix 를 사용자 디렉터리로 변경. log: $LOG_FILE"
            exit "$rc"
        fi
    fi
    step "  disk install 완료: oh-my-openagent@$EXPECTED_VERSION"
else
    step "  [SKIP] --skip-install 플래그"
fi

# ── 3. doctor 검증 ─────────────────────────────────────────────────
step "oh-my-openagent doctor 검증"
DOCTOR_LOG="${TMPDIR:-/tmp}/omO-doctor-$(date +%Y%m%d-%H%M%S).log"
if [[ "$DRY_RUN" == true ]]; then
    log_info "DRY-RUN: bunx oh-my-openagent doctor (log: $DOCTOR_LOG)"
else
    export FORCE_NO_COLOR=1 NO_COLOR=1 CI=1
    rc=0
    timeout 300 bunx oh-my-openagent doctor </dev/null >"$DOCTOR_LOG" 2>"$DOCTOR_LOG.err" || rc=$?
    if [[ -s "$DOCTOR_LOG.err" ]]; then
        { printf '%s\n' "---STDERR---"; cat "$DOCTOR_LOG.err"; } >>"$DOCTOR_LOG"
    fi
    rm -f "$DOCTOR_LOG.err"
    if (( rc != 0 )); then
        tail -n 20 "$DOCTOR_LOG" >&2 || true
        err_step "doctor 실패 (exit=$rc). log: $DOCTOR_LOG"
        exit "$rc"
    fi
    step "  doctor OK"
fi

# ── 4. 프로젝트 설정 확인 ──────────────────────────────────────────
step "프로젝트 설정 점검"

PROJECT_CONFIG="$REPO_ROOT/opencode.jsonc"
if [[ -f "$PROJECT_CONFIG" ]]; then
    if grep -qE '"oh-my-openagent(@5\.[0-9]+\.[0-9]+)?"' "$PROJECT_CONFIG"; then
        step "  [OK] opencode.jsonc plugin 등록 확인"
    else
        log_warn "opencode.jsonc 에 'oh-my-openagent' plugin 미등록"
    fi
else
    log_warn "opencode.jsonc 없음"
fi

PROJECT_OMO="$REPO_ROOT/.omo/omo.jsonc"
if [[ -f "$PROJECT_OMO" ]]; then
    step "  [OK] .omo/omo.jsonc 존재 (agent override 적용됨)"

    # Opt-in feature 점검 (name | 정규식 | 필수 여부)
    OPT_IN_CHECKS=(
        'team_mode|"team_mode"[[:space:]]*:[[:space:]]*\{|true'
        'hashline_edit|"hashline_edit"[[:space:]]*:[[:space:]]*true|true'
        'comment_checker|"comment_checker"[[:space:]]*:|true'
        'tmux_visualization|"tmux_visualization"[[:space:]]*:[[:space:]]*true|true'
        'telemetry:false|"telemetry"[[:space:]]*:[[:space:]]*false|true'
        'rules/ 디렉터리|\.omo/rules/|false'
    )
    for check in "${OPT_IN_CHECKS[@]}"; do
        IFS='|' read -r name pattern required <<<"$check"
        if grep -qE "$pattern" "$PROJECT_OMO"; then
            log_info "    [OK] $name"
        elif [[ "$required" == true ]]; then
            log_warn "    $name 미설정 — 필요한 경우 .omo/omo.jsonc 에 추가"
        fi
    done
else
    log_warn ".omo/omo.jsonc 없음 — agent default chain (Anthropic-first) 적용됨"
fi

# Option T5 project hooks 는 2026-11-10 제거됨.
# .opencode/hooks-t5/ 와 .claude/settings.json.template 이 더 이상 없어 배포할 것이 없다.
# mnm hooks 는 omO 의 claude_code.hooks 브리지를 통해 ~/.claude/settings.json 으로 OpenCode 에 도달한다.

step "완료. OpenCode 를 재시작하면 omO 설정이 활성화됩니다."
exit 0
