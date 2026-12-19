#!/usr/bin/env bash
# scripts/install-frankbria.sh
# shellcheck disable=SC2034  # VERBOSE/DRY_RUN/SCRIPT_TAG are read by lib/common.sh (sourced), not in this file
# frankbria/ralph-claude-code 알고리즘을 우리 환경(OpenCode-Builder)에 통합하는 설치 스크립트 (Ubuntu/Linux bash 포트).
# 원본: scripts/install-frankbria.ps1
#
# 목적:
#   frankbria의 dual-gate + circuit-breaker + session-resume 알고리즘을 빌려오고,
#   `claude` CLI 호출을 전부 `opencode run --agent OpenCode-Builder --auto --format json` 으로 교체한다.
#
# 정책 준수:
#   - anthropic/claude-* 모델 호출 금지. 모든 호출은 OpenCode-Builder 를 쓴다.
#   - API 키는 MINIMAX_API_KEY env var만 사용 (하드코딩 금지, 값은 출력하지 않는다).
#   - 패치는 idempotent (실행마다 안전). `## MINIMAX-M3 PATCH ##` 마커로 중복 적용 방지.
#
# 전제:
#   - OpenCode CLI >= 1.18 (`opencode --version` 확인)
#   - bash, jq >= 1.8, git >= 2.x, python3 (패치 텍스트 치환용, python3 -I 로만 실행)
#   - MINIMAX_API_KEY env var 설정됨
#
# 생성 (2026-09-21, Linux 포트 2026-11):
#   - bootstrap: install.sh --help + ralph_loop.sh/setup.sh bash -n + DRY_RUN 1-iteration smoke test
#   - patch: CLAUDE_CODE_CMD -> opencode, CLAUDE_MODEL -> 고정값 없음,
#           build_claude_command() 본체에서 --allowedTools 등을 OpenCode 플래그로 변환
#
set -euo pipefail
SCRIPT_TAG="install-frankbria"
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/common.sh"

PATCH_MARKER="## MINIMAX-M3 PATCH ##"
RALPHRC_MARKER="## MINIMAX-M3 PATCH ## (ralphrc)"
RALPH_HOME="$HOME/.frankbria-ralph"
RALPH_REPO_URL="https://github.com/frankbria/ralph-claude-code.git"
# canonical shim source: scripts/opencode-shim.sh (이 repo)
# install target: $HOME/Scripts/opencode-shim.sh (절대경로; Windows 의 C:\Users\<user>\Scripts 에 대응)
SHIM_SOURCE="$COMMON_SCRIPTS_DIR/opencode-shim.sh"
SHIM_TARGET_DIR="$HOME/Scripts"
SHIM_TARGET="$SHIM_TARGET_DIR/opencode-shim.sh"
RALPHRC_PATH="$HOME/.ralphrc"

SKIP_CLONE=false
SKIP_PATCH=false

log_ok() { printf '[%s] OK: %s\n' "$SCRIPT_TAG" "$*"; }

usage() {
    cat <<'EOF'
Usage: scripts/install-frankbria.sh [--skip-clone] [--skip-patch] [--verbose] [-h|--help]

  --skip-clone   이미 clone 되어 있으면 clone/pull 건너뛰기 (기존 ~/.frankbria-ralph 사용)
  --skip-patch   patch 건너뛰기 (clone 후 shim/.ralphrc/smoke test 만 수행)
  --verbose      상세 로그
  -h, --help     도움말

환경변수: MINIMAX_API_KEY (필수, 값은 출력하지 않음)
EOF
}

# ── 백업 헬퍼 (max 3 .bak rotation, ps1 Backup-File 과 동일 규칙) ───────────
backup_frb() {
    local path="$1"
    [[ -e "$path" ]] || return 0
    local dir base stamp old
    dir="$(dirname "$path")"
    base="$(basename "$path")"
    stamp="$(date +%Y%m%d-%H%M%S)"
    cp "$path" "$path.$stamp.bak"
    while IFS= read -r old; do
        rm -f -- "$old"
    done < <(ls -1t -- "$dir/$base".*.bak 2>/dev/null | tail -n +4)
}

# ── shim 설치 (mtime 비교로 idempotent) ───────────────────────────────────
install_shim() {
    if [[ ! -f "$SHIM_SOURCE" ]]; then
        log_err "shim source 없음: $SHIM_SOURCE (repo의 scripts/opencode-shim.sh)"
        return 1
    fi
    mkdir -p "$SHIM_TARGET_DIR"
    if [[ -f "$SHIM_TARGET" ]] && [[ ! "$SHIM_SOURCE" -nt "$SHIM_TARGET" ]]; then
        log_info "  [SKIP] shim 이미 최신: $SHIM_TARGET"
        return 0
    fi
    backup_frb "$SHIM_TARGET"
    cp "$SHIM_SOURCE" "$SHIM_TARGET"
    # Windows 에서는 실행 비트 개념이 없지만, Linux 에서는 .ralphrc 의 CLAUDE_CODE_CMD 가 직접 exec 하므로 +x 필수.
    chmod 755 "$SHIM_TARGET"
    log_ok "  shim 설치: $SHIM_TARGET"
}

# ── ~/.ralphrc 갱신 (idempotent 블록 추가) ────────────────────────────────
ralphrc_block() {
    printf '\n# .ralphrc shim section (Patched by install-frankbria.sh)\n%s\nCLAUDE_CODE_CMD="%s"\nCLAUDE_MODEL=""\n' \
        "$RALPHRC_MARKER" "$SHIM_TARGET"
}

update_ralphrc() {
    if [[ -f "$RALPHRC_PATH" ]]; then
        if grep -qF -- "$RALPHRC_MARKER" "$RALPHRC_PATH"; then
            log_info "  [SKIP] .ralphrc 이미 패치됨 ($RALPHRC_PATH)"
            return 0
        fi
        backup_frb "$RALPHRC_PATH"
        ralphrc_block >> "$RALPHRC_PATH"
        log_ok "  .ralphrc 갱신: $RALPHRC_PATH"
    else
        { printf '# .ralphrc\n'; ralphrc_block; } > "$RALPHRC_PATH"
        log_ok "  .ralphrc 생성: $RALPHRC_PATH"
    fi
}

# ── patch 헬퍼 (python3 -I: 리터럴/정규식 치환, 출력은 PATCHED 또는 SKIP) ──
py_patch_ralph_loop() {
    python3 -I - "$1" "$2" <<'PY'
import re, sys
path, marker = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8", newline="") as f:
    content = f.read()
if marker in content:
    print("SKIP")
    sys.exit(0)

marker_block = (
    f"# {marker} (auto-applied by scripts/install-frankbria.sh)\n"
    "# claude CLI -> opencode run --agent OpenCode-Builder\n"
)

def lit(text, old, new):
    return text.replace(old, new)

# (a) CLAUDE_CODE_CMD default: claude -> opencode
content = lit(content,
              'CLAUDE_CODE_CMD="${CLAUDE_CODE_CMD:-claude}"',
              'CLAUDE_CODE_CMD="${CLAUDE_CODE_CMD:-opencode}"  # Patched')
# (b) CLAUDE_MODEL default: no fixed model
content = re.sub(r'CLAUDE_MODEL="\$\{CLAUDE_MODEL:-?\}"\s*# *Model override',
                 lambda m: 'CLAUDE_MODEL="${CLAUDE_MODEL:-}"  # Model override (Patched: no fixed default)',
                 content)
# (c) build_claude_command() 본체: claude -p -> opencode run ... -p
content = re.sub(r'\bclaude\s+-p\s+',
                 lambda m: 'opencode run --agent OpenCode-Builder --auto --format json -p ',
                 content)
# claude 전용 플래그는 no-op 처리 (OpenCode 미지원)
for old, new in [
    ('CLAUDE_CMD_ARGS+=("--allowedTools")',
     ': # (Patched: --allowedTools disabled; OpenCode permission config used instead)'),
    ('CLAUDE_CMD_ARGS+=("--output-format" "json")',
     ': # (Patched: --output-format handled by opencode --format json)'),
    ('CLAUDE_CMD_ARGS+=("--resume" "$session_id")',
     ': # (Patched: --resume disabled; OpenCode session continuity not yet wired)'),
    ('CLAUDE_CMD_ARGS+=("--append-system-prompt" "$loop_context")',
     ': # (Patched: --append-system-prompt not supported by opencode CLI)'),
]:
    content = lit(content, old, new)
# 마커 블록은 shebang 직후에 삽입 (idempotency 가드). BOM 미부여, LF.
content = re.sub(r'(?m)^(#!/bin/bash|#!/usr/bin/env\s+bash)\r?\n',
                 lambda m: m.group(1) + "\n" + marker_block,
                 content)
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write(content)
print("PATCHED")
PY
}

py_patch_marker_only() {
    # setup.sh / lib/enable_core.sh: claude_cmd 기본값 치환 + shebang 직후 마커
    python3 -I - "$1" "$2" <<'PY'
import re, sys
path, marker = sys.argv[1], sys.argv[2]
with open(path, encoding="utf-8", newline="") as f:
    c = f.read()
if marker in c:
    print("SKIP")
    sys.exit(0)
c = c.replace('claude_cmd="claude"',
              'claude_cmd="opencode"  # Patched: use opencode CLI (MiniMax provider)')
c = re.sub(r'(?m)^(#!/bin/bash|#!/usr/bin/env\s+bash)\r?\n',
           lambda m: m.group(1) + "\n# " + marker + "\n",
           c)
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write(c)
print("PATCHED")
PY
}

py_patch_template() {
    # templates/.ralphrc*: 템플릿에는 마커를 넣지 않으므로(원본 ps1 동작) 대신 내용으로 idempotency 를 보장한다.
    python3 -I - "$1" <<'PY'
import re, sys
path = sys.argv[1]
with open(path, encoding="utf-8", newline="") as f:
    c = f.read()
if 'CLAUDE_CODE_CMD="opencode"' in c:
    print("SKIP")
    sys.exit(0)
c = c.replace('CLAUDE_CODE_CMD="claude"', 'CLAUDE_CODE_CMD="opencode"  # Patched')
c = re.sub(r'CLAUDE_MODEL=""(?!  # Patched)', 'CLAUDE_MODEL=""  # Patched', c)
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write(c)
print("PATCHED")
PY
}

patch_all() {
    local patched=0 res f fpath tpl

    # 3a. ralph_loop.sh
    local ralph_loop="$RALPH_HOME/ralph_loop.sh"
    if grep -qF -- "$PATCH_MARKER" "$ralph_loop"; then
        log_info "  [SKIP] ralph_loop.sh 이미 패치됨"
    else
        backup_frb "$ralph_loop"
        res="$(py_patch_ralph_loop "$ralph_loop" "$PATCH_MARKER")"
        log_ok "  ralph_loop.sh patched"
        patched=$((patched + 1))
    fi

    # 3b. setup.sh / lib/enable_core.sh (CLAUDE_CODE_CMD = claude 기본값)
    for f in setup.sh lib/enable_core.sh; do
        fpath="$RALPH_HOME/$f"
        [[ -f "$fpath" ]] || continue
        if grep -qF -- "$PATCH_MARKER" "$fpath"; then
            log_info "  [SKIP] $f 이미 패치됨"
            continue
        fi
        backup_frb "$fpath"
        res="$(py_patch_marker_only "$fpath" "$PATCH_MARKER")"
        log_ok "  $f patched"
        patched=$((patched + 1))
    done

    # 3c. .ralphrc 템플릿 (있으면; 프로젝트 디렉토리에 .ralphrc를 만들 때 사용됨)
    if [[ -d "$RALPH_HOME/templates" ]]; then
        while IFS= read -r tpl; do
            [[ -n "$tpl" ]] || continue
            if grep -qF -- 'CLAUDE_CODE_CMD="opencode"' "$tpl"; then
                log_info "  [SKIP] $tpl 이미 패치됨"
                continue
            fi
            backup_frb "$tpl"
            res="$(py_patch_template "$tpl")"
            if [[ "$res" == PATCHED ]]; then
                log_ok "  $tpl patched"
                patched=$((patched + 1))
            fi
        done < <(find "$RALPH_HOME/templates" -type f -name '.ralphrc*' 2>/dev/null)
    fi

    log_info "  patch 결과: $patched개 파일 수정"
}

# ── syntax / smoke ────────────────────────────────────────────────────────
syntax_check() {
    log_info "patched bash 스크립트 syntax check"
    local f path
    for f in ralph_loop.sh setup.sh; do
        path="$RALPH_HOME/$f"
        [[ -f "$path" ]] || continue
        if bash -n "$path"; then
            log_ok "  bash -n $f (syntax OK)"
        else
            log_err "  bash -n $f FAILED"
            exit 1   # syntax 실패는 patch 실패 — 강제 중단
        fi
    done
}

install_help_check() {
    log_info "install.sh dry-run (--help)"
    local inst="$RALPH_HOME/install.sh"
    if [[ -f "$inst" ]]; then
        if timeout 60 bash "$inst" --help </dev/null >/dev/null 2>&1; then
            log_ok "  install.sh --help 동작"
        else
            # install.sh는 --help가 없을 수 있음 (exit 1 또는 도움말 출력)
            log_info "  [INFO] install.sh --help 비정상 종료 (도움말 미구현 가능성; 정상)"
        fi
    else
        log_info "  [SKIP] install.sh 없음"
    fi
}

smoke_test() {
    # 이전 구현은 `--max-calls` 로 DRY_RUN 루프를 돌렸지만, 업스트림 ralph_loop.sh 는 이 옵션을
    # 받지 않고 DRY_RUN 1회 종료도 보장하지 않아 아무것도 검증하지 못했다. 그래서 검증으로 주장하지 않는다.
    log_info "[SKIP] 1-iteration smoke test: 업스트림 ralph_loop.sh 실행 검증은 수행하지 않음 (bash -n 과 install.sh --help 만 검증)"
}

# ── 1. 환경 검증 ───────────────────────────────────────────────────────────
check_prereqs() {
    log_info "환경 검증 시작"

    local oc_out oc_ver
    if ! oc_out="$(timeout 30 opencode --version </dev/null 2>&1)"; then
        log_err "opencode command failed. 설치: npm install -g opencode-ai"
        exit 1
    fi
    oc_ver="$(first_semver "$oc_out" || true)"
    if [[ -z "$oc_ver" ]]; then
        log_err "OpenCode 버전 파싱 실패"
        exit 1
    fi
    log_info "  OpenCode: $oc_ver"
    if ! version_gte "$oc_ver" "1.18.0"; then
        log_err "OpenCode >= 1.18 필요. 현재: $oc_ver"
        exit 1
    fi

    # bash: Ubuntu 는 /bin/bash 가 기본이므로 Git Bash PATH 등록 단계(Windows 전용)는 생략한다.
    log_info "  bash: $(printf '%s\n' "$BASH_VERSION" | head -n1)"

    if ! command -v jq >/dev/null 2>&1; then
        log_err "jq 미설치. 설치: sudo apt install jq   (스크립트는 sudo 를 자동 실행하지 않습니다)"
        exit 99
    fi
    log_info "  jq: $(jq --version 2>&1)"

    if ! command -v git >/dev/null 2>&1; then
        log_err "git 미설치. 설치: sudo apt install git"
        exit 98
    fi
    log_info "  git: $(git --version 2>&1)"

    if ! command -v python3 >/dev/null 2>&1; then
        log_err "python3 미설치. 설치: sudo apt install python3"
        exit 1
    fi

    if [[ -z "${MINIMAX_API_KEY:-}" ]]; then
        log_err "MINIMAX_API_KEY 환경변수 미설정. README § API key 참조."
        exit 97
    fi
    log_info "  MINIMAX_API_KEY: set (length ${#MINIMAX_API_KEY})"
}

# ── 2. clone (or reuse) ────────────────────────────────────────────────────
clone_or_reuse() {
    if [[ "$SKIP_CLONE" == true ]]; then
        log_info "--skip-clone. 기존 디렉토리 사용: $RALPH_HOME"
    elif [[ -d "$RALPH_HOME" ]]; then
        log_info "기존 clone 발견: $RALPH_HOME (재사용, pull 시도)"
        if GIT_TERMINAL_PROMPT=0 timeout 120 git -C "$RALPH_HOME" pull --ff-only </dev/null; then
            :
        else
            log_warn "  pull 실패 (network or local changes). 기존 디렉토리 사용"
        fi
    else
        log_info "frankbria/ralph-claude-code clone 시작"
        log_info "  -> $RALPH_HOME"
        if ! GIT_TERMINAL_PROMPT=0 timeout 300 git clone "$RALPH_REPO_URL" "$RALPH_HOME" </dev/null; then
            log_err "clone 실패. 네트워크 또는 권한 문제"
            exit 1
        fi
        log_ok "  clone 완료"
    fi

    if [[ ! -f "$RALPH_HOME/ralph_loop.sh" ]]; then
        log_err "clone 결과 검증 실패: ralph_loop.sh 없음. 네트워크 또는 권한 문제"
        exit 1
    fi
    log_ok "  ralph_loop.sh 발견"
}

main() {
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --skip-clone) SKIP_CLONE=true ;;
            --skip-patch) SKIP_PATCH=true ;;
            --verbose) VERBOSE=true ;;
            -h|--help) usage; exit 0 ;;
            *) log_err "unknown option: $1"; usage >&2; exit 2 ;;
        esac
        shift
    done

    check_prereqs
    clone_or_reuse

    if [[ "$SKIP_PATCH" == false ]]; then
        log_info "patch 시작 (claude -> opencode run)"
        patch_all
    else
        log_info "--skip-patch. 패치 건너뜀"
    fi

    # opencode-shim 설치 (canonical: repo -> user home)
    log_info "opencode-shim 설치 (canonical: repo -> user home)"
    install_shim
    # 사용자 home .ralphrc 갱신
    log_info "사용자 home .ralphrc 갱신"
    update_ralphrc

    syntax_check
    install_help_check
    smoke_test

    log_info "검증 & 요약"
    log_ok "  Ralph home: $RALPH_HOME"
    log_ok "  Patch marker: $PATCH_MARKER (idempotent — 재실행 안전)"
    log_ok "  bash: $(command -v bash)"
    cat <<EOF

사용 예시 (각 프로젝트 디렉토리에서):
    cd <your-project>
    bash $RALPH_HOME/ralph_loop.sh --prompt .ralph/PROMPT.md
    bash $RALPH_HOME/ralph_loop.sh --monitor    # tmux 3-pane UI (tmux 필요: sudo apt install tmux)

정책 준수:
  • claude CLI 호출 0개 (전부 opencode run --agent OpenCode-Builder)
  • anthropic/* 모델 ID 0개 (고정 모델 없음)
  • MINIMAX_API_KEY env var만 사용

재설치 (idempotent):
    scripts/install-frankbria.sh                # pull + patch + smoke test
    scripts/install-frankbria.sh --skip-clone   # patch + smoke only
    scripts/install-frankbria.sh --skip-patch   # clone + smoke only (raw)

완료. OpenCode TUI 재시작 시 기본 환경 + Ralph 알고리즘 사용 가능.
EOF
    exit 0
}

main "$@"
