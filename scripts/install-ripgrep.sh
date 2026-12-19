#!/usr/bin/env bash
# scripts/install-ripgrep.sh
# ============================================================
# ripgrep (rg) 설치 확인 스크립트 (Linux/Ubuntu 포트, install-ripgrep.ps1 대응)
#
# 동작: rg 가 PATH 에 있으면 버전을 출력하고 exit 0 (멱등).
#       없으면 설치 명령을 출력하고 exit 1. 자동 설치/sudo 는 하지 않는다.
#       (Windows 원본은 winget 으로 설치하지만 Linux 에는 같은 역할의 패키지 관리자가
#        없으므로, Ubuntu 에서는 apt 명령을 안내만 한다.)
#
# 사용:
#   ./scripts/install-ripgrep.sh
#   ./scripts/install-ripgrep.sh --help
# ============================================================

set -euo pipefail

# shellcheck disable=SC2034  # SCRIPT_TAG 는 source 하는 common.sh 의 log_* 함수가 사용
SCRIPT_TAG="install-ripgrep"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

show_help() {
    cat <<'EOF'
사용법: install-ripgrep.sh [-h|--help]

rg (ripgrep) 이 PATH 에 있는지 확인한다. 있으면 경로와 버전을 출력하고 종료 코드 0,
없으면 설치 명령을 안내하고 종료 코드 1. 이 스크립트는 설치를 직접 실행하지 않는다.
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        -h|--help) show_help; exit 0 ;;
        *) log_err "unknown argument: $1"; show_help >&2; exit 2 ;;
    esac
done

log_info "ripgrep (rg) 설치 여부 확인 ..."

if RG_PATH="$(command -v rg 2>/dev/null)"; then
    log_info "ripgrep is already installed. Nothing to do."
    log_info "rg path: ${RG_PATH}"
    # 버전 출력 (일부 빌드는 non-zero 를 낼 수 있으므로 실패해도 무시)
    timeout 10 rg --version </dev/null 2>&1 | strip_ansi || true
    exit 0
fi

log_err "ripgrep (rg) 이 PATH 에 없습니다."
# 안내만 출력한다 (sudo 는 자동 실행하지 않음). printf 는 bash 내장이라 PATH 에 의존하지 않는다.
printf '%s\n' \
    "Ubuntu 에서 설치 (sudo 필요, 직접 실행):" \
    "  sudo apt-get update && sudo apt-get install -y ripgrep" \
    "" \
    "다른 방법:" \
    "  cargo install ripgrep        (Rust 툴체인 필요)" \
    "  brew install ripgrep         (Homebrew 사용 시)" \
    "" \
    "설치 후 새 터미널을 열거나 OpenCode/TUI 를 재시작해 PATH 를 반영한다." >&2
exit 1
